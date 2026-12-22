/**
 * Sign-in, sessions, organizations and API keys: better-auth, as in v1, over the
 * v2 SQLite schema (D1 or libsql). The tables keep v1's fields so users,
 * sessions and keys migrate across unchanged.
 *
 * KF Auth is the only sign-in method (OIDC via genericOAuth). The `kf_underlay`
 * client is shared by www, next and staging; each host needs its callback
 * registered in kf-auth (edge-redesign-build.md, finding 14).
 *
 * D1 has no interactive transactions, so the adapter runs without them.
 */
import { apiKey } from '@better-auth/api-key'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { genericOAuth } from 'better-auth/plugins'
import { organization } from 'better-auth/plugins/organization'
import { and, eq, ne } from 'drizzle-orm'

import type { Principal } from '../api/access.js'
import type { Authenticate } from '../app.js'
import * as schema from '../db/schema.js'
import { freeAddress } from '../lib/addresses.js'
import { applyPendingMembers } from '../lib/pending-members.js'
import { validateOrgSlug } from '../lib/slug.js'
import type { Db, Ports } from '../ports.js'
import type { Kf } from './kf.js'

export interface AuthConfig {
  appUrl: string
  /** better-auth secret (v1's SESSION_SECRET). */
  secret: string
  oidc: {
    /** Public issuer URL (browser redirects). */
    issuerUrl: string
    /** Issuer URL for server-to-server calls; on Workers the same as issuerUrl. */
    internalUrl: string
    clientId: string
    clientSecret: string
  }
  /** Extra trusted origins (e.g. http:// variants in dev). */
  trustedOrigins?: string[]
}

/** Where someone with no KF account asks for one. */
export const HELP_EMAIL = 'help@underlay.org'

/**
 * Every organization belongs to a KF account (a party KF does business with),
 * one its creator is a member of. KF sets the account up on request: that
 * keeps a gate on who uses Underlay, and gives usage somewhere to be billed.
 */
export const NO_KF_ACCOUNT = `An Underlay organization belongs to a Knowledge Futures account. Email ${HELP_EMAIL} and we'll set one up for you.`

function assertValidSlug(slug: unknown) {
  const err = validateOrgSlug(slug)
  if (err) throw new APIError('BAD_REQUEST', { message: err })
}

/** A key's limits, when given, are ids. */
function assertKeyLimits(metadata: unknown) {
  const m = (metadata ?? {}) as { collectionIds?: unknown; organizationId?: unknown }
  const isId = (v: unknown) => typeof v === 'string' && v !== ''
  const ids = m.collectionIds
  if (ids != null && !(Array.isArray(ids) && ids.length > 0 && ids.every(isId)))
    throw new APIError('BAD_REQUEST', { message: 'collectionIds must be a list of collection ids' })
  if (m.organizationId != null && !isId(m.organizationId))
    throw new APIError('BAD_REQUEST', { message: 'organizationId must be an organization id' })
}

export function createAuth(
  db: Db,
  cfg: AuthConfig,
  waitUntil: (p: Promise<unknown>) => void,
  kf?: Kf,
) {
  const oidc = cfg.oidc
  return betterAuth({
    database: drizzleAdapter(db, { provider: 'sqlite', schema, transaction: false }),
    baseURL: cfg.appUrl,
    basePath: '/api/auth',
    secret: cfg.secret,
    trustedOrigins: [cfg.appUrl, ...(cfg.trustedOrigins ?? [])],
    advanced: {
      database: { generateId: () => crypto.randomUUID() },
      backgroundTasks: { handler: waitUntil },
    },
    // The session and user ride in a signed cookie for five minutes, so a signed-in
    // request skips the session lookup; a revoked session lasts that long here.
    session: { cookieCache: { enabled: true, maxAge: 5 * 60 } },
    hooks: {
      // Making or changing a key reads the session from the database, not its cookie.
      before: createAuthMiddleware(async (ctx) => {
        if (!ctx.request || ctx.request.method === 'GET' || !ctx.path.startsWith('/api-key/'))
          return
        const session = await getSessionFromCtx({ ...ctx, query: { disableCookieCache: true } })
        if (!session) throw new APIError('UNAUTHORIZED', { message: 'Unauthorized' })
        assertKeyLimits(ctx.body?.metadata)
      }),
    },
    plugins: [
      genericOAuth({
        config: [
          {
            providerId: 'kf-auth',
            authorizationUrl: `${oidc.issuerUrl}/api/auth/oauth2/authorize`,
            tokenUrl: `${oidc.internalUrl}/api/auth/oauth2/token`,
            userInfoUrl: `${oidc.internalUrl}/api/auth/oauth2/userinfo`,
            clientId: oidc.clientId,
            clientSecret: oidc.clientSecret,
            scopes: ['openid', 'profile', 'email', 'offline_access'],
            pkce: true,
            // KF Auth is where name, email and picture change: take them at every
            // sign-in, or an invitation to someone's new address never matches.
            overrideUserInfo: true,
            mapProfileToUser: async (profile) => {
              if (profile.email)
                await freeAddress(db, kf, profile.email, String(profile.sub ?? profile.id))
              return {
                name: profile.name ?? profile.email?.split('@')[0] ?? 'User',
                email: profile.email,
                image: profile.picture ?? null,
              }
            },
          },
        ],
      }),
      organization({
        schema: {
          organization: {
            additionalFields: {
              bio: { type: 'string', required: false, input: true },
              website: { type: 'string', required: false, input: true },
              // Set only by the logo upload (api/avatars.ts), never by a client.
              avatarUrl: { type: 'string', required: false, input: false },
              // Server-controlled, as in v1: a caller must not claim another
              // institution's NAAN.
              arkNaan: { type: 'string', required: false, input: false },
              // KF's NAAN for the org: only a KF steward turns it on (api/ark.ts).
              arkKfNaan: { type: 'boolean', required: false, input: false },
              // Picked in the new-org form, and checked in the hooks below against
              // the caller's own KF orgs: /api/kf/summary trusts it.
              kfOrgId: { type: 'string', required: false, input: true },
            },
          },
        },
        organizationHooks: {
          beforeCreateOrganization: async ({ organization: org, user }) => {
            assertValidSlug(org.slug)
            // Logo fields would take any URL; logos come from the upload only.
            const base = { ...org, logo: null, avatarUrl: null }
            const asked = (org as { kfOrgId?: string | null }).kfOrgId
            if (asked && kf && (await kf.entitled(user.id, asked))) return { data: base }
            throw new APIError('FORBIDDEN', { message: NO_KF_ACCOUNT })
          },
          beforeUpdateOrganization: async ({ organization: org, user }) => {
            if (org.slug !== undefined) assertValidSlug(org.slug)
            // An org keeps a KF account: it may move to another one the caller belongs to.
            const asked = (org as { kfOrgId?: string | null }).kfOrgId
            if (asked === undefined) return
            if (!asked) throw new APIError('BAD_REQUEST', { message: NO_KF_ACCOUNT })
            if (kf && (await kf.entitled(user.id, asked))) return
            throw new APIError('FORBIDDEN', { message: 'Not a KF organization you belong to' })
          },
        },
      }),
      apiKey({
        defaultPrefix: 'ul',
        customKeyGenerator: async ({ length }) => {
          const { generateRandomString } = await import('better-auth/crypto')
          return `ul_${generateRandomString(length, 'a-z', 'A-Z')}`
        },
        enableMetadata: true,
        // Don't make requests wait on the lastRequest write (v1 setting).
        deferUpdates: true,
        keyExpiration: { minExpiresIn: 0 },
        rateLimit: { enabled: false },
        permissions: {
          defaultPermissions: async (_referenceId, ctx) => {
            // A key never acts beyond its holder's role (api/access.ts capRole), so
            // the client may ask for any scope: admin keys keep the holder's admin
            // powers, write keys act as members.
            const scope = ctx.body?.metadata?.scope
            if (scope === 'admin') return { collections: ['admin', 'write', 'read'] }
            if (scope === 'write') return { collections: ['write', 'read'] }
            return { collections: ['read'] }
          },
        },
      }),
    ],
    databaseHooks: {
      user: {
        update: {
          // An email another account here holds (a stale address KF Auth has since
          // given someone else) would break the unique index and the sign-in with it:
          // keep the old one instead. When the holder is this user, nothing changes.
          before: async (data) => {
            if (typeof data.email !== 'string') return
            const [holder] = await db
              .select({ id: schema.user.id })
              .from(schema.user)
              .where(eq(schema.user.email, data.email.toLowerCase()))
              .limit(1)
            if (holder) return { data: { ...data, email: undefined } }
          },
        },
      },
      account: {
        create: {
          // An account here has one KF user: only one with none yet (from v1) is linked.
          before: async (account) => {
            const [other] = await db
              .select({ id: schema.account.id })
              .from(schema.account)
              .where(
                and(
                  eq(schema.account.userId, account.userId),
                  eq(schema.account.providerId, account.providerId),
                  ne(schema.account.accountId, account.accountId),
                ),
              )
              .limit(1)
            if (other)
              throw new APIError('CONFLICT', { message: 'Linked to another KF Auth account' })
          },
          after: async (account) => {
            // One account per provider per user (v1).
            await db
              .delete(schema.account)
              .where(
                and(
                  eq(schema.account.userId, account.userId),
                  eq(schema.account.providerId, account.providerId),
                  ne(schema.account.id, account.id),
                ),
              )
          },
        },
      },
      // No organization for a new user (v1 made a personal one): collections
      // belong to organizations, and an organization to a KF account.
      session: {
        create: {
          // Orgs that added this person's address before they had an account here
          // (api/org-members.ts): they join as they sign in. Never blocks the sign-in.
          after: async (session) => {
            try {
              const [u] = await db
                .select({ email: schema.user.email })
                .from(schema.user)
                .where(eq(schema.user.id, session.userId))
                .limit(1)
              if (u?.email) await applyPendingMembers(db, kf, session.userId, u.email)
            } catch (err) {
              console.error('[pending-members]', err)
            }
          },
        },
      },
    },
  })
}

export type Auth = ReturnType<typeof createAuth>

/** A Bearer key (or ?token=) that isn't a valid key: the request gets 401, not anonymity. */
export class InvalidKeyError extends Error {
  constructor() {
    super('Invalid or expired API key')
    this.name = 'InvalidKeyError'
  }
}

export const keyConfig = {
  /** How long an isolate trusts a key row it read (a revoked key works this much longer). */
  cacheMs: 30_000,
  /** `last_request` is written at most this often per key, not on every request. */
  lastRequestEveryMs: 60 * 60 * 1000,
}

type KeyRow = typeof schema.apikey.$inferSelect
const keyRows = new WeakMap<object, Map<string, { at: number; row: KeyRow | null }>>()

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

/** better-auth stores JSON columns as strings, older rows twice over. */
export function jsonColumn<T>(v: unknown): T | null {
  let out = v
  for (let i = 0; i < 2 && typeof out === 'string'; i++) {
    try {
      out = JSON.parse(out)
    } catch {
      return null
    }
  }
  return (out as T) ?? null
}

/** A key's row by its hash (better-auth's: unpadded base64url SHA-256), cached briefly. */
async function keyRow(db: Db, key: string): Promise<KeyRow | null> {
  const hashed = b64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))),
  )
  let cache = keyRows.get(db)
  if (!cache) keyRows.set(db, (cache = new Map()))
  const hit = cache.get(hashed)
  if (hit && Date.now() - hit.at < keyConfig.cacheMs) return hit.row
  const [row] = await db
    .select()
    .from(schema.apikey)
    .where(and(eq(schema.apikey.key, hashed), eq(schema.apikey.configId, 'default')))
    .limit(1)
  if (cache.size > 1_000) cache.clear()
  cache.set(hashed, { at: Date.now(), row: row ?? null })
  return row ?? null
}

/**
 * Verify an API key against its row directly. better-auth's verifyApiKey writes
 * the row on every request (lastRequest, updatedAt), a D1 write per keyed call;
 * here `last_request` is written at most hourly. Keys with a usage limit
 * (`remaining`) still go through better-auth, which counts them down.
 */
async function verifyKey(auth: Auth, ports: Ports, key: string): Promise<Principal | null> {
  const row = await keyRow(ports.db, key)
  if (!row || row.enabled === false) return null
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null
  let k = row as unknown as {
    referenceId: string
    permissions?: unknown
    metadata?: unknown
  }
  if (row.remaining !== null) {
    const result = await auth.api.verifyApiKey({ body: { key } }).catch(() => null)
    if (!result?.valid || !result.key) return null
    k = result.key as unknown as typeof k
  } else if (
    !row.lastRequest ||
    Date.now() - row.lastRequest.getTime() > keyConfig.lastRequestEveryMs
  ) {
    const now = new Date()
    row.lastRequest = now
    ports.waitUntil(
      ports.db
        .update(schema.apikey)
        .set({ lastRequest: now })
        .where(eq(schema.apikey.id, row.id))
        .then(() => {})
        .catch((err: unknown) => console.error('[auth] lastRequest write failed', err)),
    )
  }
  const perms = jsonColumn<Record<string, string[]>>(k.permissions)?.collections ?? []
  const scope = perms.includes('admin') ? 'admin' : perms.includes('write') ? 'write' : 'read'
  const metadata = jsonColumn<{ collectionIds?: string[]; organizationId?: unknown }>(k.metadata)
  const [org] = await ports.db
    .select({ id: schema.organization.id })
    .from(schema.organization)
    .where(eq(schema.organization.id, k.referenceId))
    .limit(1)
  return {
    userId: k.referenceId,
    scope,
    collectionIds: metadata?.collectionIds?.length ? metadata.collectionIds : null,
    ...(org ? { orgId: org.id } : {}),
    // A person's key made for one organization. Its creator wrote the id, so it can only
    // narrow the key: what the key may do there is still its holder's membership.
    ...(!org && typeof metadata?.organizationId === 'string' && metadata.organizationId
      ? { onlyOrgId: metadata.organizationId }
      : {}),
  }
}

/**
 * The request authenticator: API keys (Bearer, or ?token= on GET for share
 * links), then the session cookie. A key that doesn't verify throws
 * InvalidKeyError (401), rather than passing as anonymous.
 */
export function authenticator(getAuth: (ports: Ports) => Auth): Authenticate {
  return async (req, ports, setCookie) => {
    const auth = getAuth(ports)
    const bearer = req.headers.get('authorization')
    const queryToken =
      req.method === 'GET' || req.method === 'HEAD'
        ? new URL(req.url).searchParams.get('token')
        : null
    // The scheme is case-insensitive (RFC 9110 §11.1). `Bearer` with no token
    // (headers arrive trimmed) is a key that doesn't verify, not anonymity.
    const scheme = bearer && /^bearer(\s+|$)/i.exec(bearer)
    const key = scheme ? bearer.slice(scheme[0].length).trim() : queryToken
    if (scheme && !key) throw new InvalidKeyError()
    if (key) {
      const principal = await verifyKey(auth, ports, key)
      if (!principal) throw new InvalidKeyError()
      return principal
    }
    try {
      const { headers, response: session } = await auth.api.getSession({
        headers: req.headers,
        returnHeaders: true,
      })
      // The cookie cache renewed, the session extended, or an expired one cleared.
      for (const cookie of headers.getSetCookie()) setCookie?.(cookie)
      if (session) {
        return {
          userId: session.user.id,
          scope: 'session',
          collectionIds: null,
          sessionId: session.session.id,
        }
      }
    } catch {
      // No session.
    }
    return null
  }
}
