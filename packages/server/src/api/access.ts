/**
 * Who is calling, and what they may do with an organization or a collection. Every
 * authorization question about orgs is answered here; routes don't read `member` rows
 * themselves.
 *
 * Two questions, kept apart on purpose:
 *
 * - memberRole: the caller's role as a member. It decides what they may read and write in
 *   the org: its private collections, uses, keys and storage. Membership only.
 * - manageRole: the role they manage the org's settings with (profile, logo, ARK, members,
 *   invitations, deletion). The same, except that a KF admin (KF Auth role 'admin') acting
 *   in person manages every org as an owner. That never widens what they read: an org's
 *   private data stays its members'.
 *
 * Keys: an org-owned key acts as its org's owner, a person's key with its holder's role,
 * and either is capped by its scope (capRole). A key confined to some collections is no
 * one in the org, and a key made for one org is no one in any other (reachesOrg).
 *
 * Authorization happens once per request: the collection's visibility and the
 * caller's membership pick which sets the caller may read (edge-redesign.md,
 * Read path). Nothing below filters individual records.
 */
import { and, eq, type SQL, sql } from 'drizzle-orm'
import type { Context } from 'hono'

import type { AppEnv } from '../app.js'
import * as schema from '../db/schema.js'
import type { Db } from '../ports.js'

export interface Principal {
  userId: string
  /** 'session' for a signed-in browser; otherwise the API key's scope. */
  scope: 'session' | 'read' | 'write' | 'admin'
  /** Collections an API key is limited to; null when unscoped. */
  collectionIds: string[] | null
  /** Set for an API key owned by an organization: it acts as a member of that org only. */
  orgId?: string
  /**
   * Set for a person's API key made for one organization (on that org's keys page): it
   * acts as its holder, with their role, in that org and nowhere else. A key made in the
   * holder's own settings has none, and reaches every organization they belong to.
   */
  onlyOrgId?: string
  /** The signed-in session's id (scope 'session' only). */
  sessionId?: string
}

/**
 * The role a caller acts with: a key's scope caps its holder's role. Sessions
 * and admin keys keep the full role; read and write keys act as members, so
 * they can't change visibility, delete, or manage mirrors, webhooks or the org.
 * A key confined to some collections acts as a member too, whatever its scope:
 * it may write to them, never manage them (see keyCannotManage).
 */
export function capRole(p: Principal, role: string | null): string | null {
  if (!role) return null
  if (p.collectionIds) return 'member'
  return p.scope === 'session' || p.scope === 'admin' ? role : 'member'
}

/** An org role that manages its collections: visibility, ARKs, webhooks, transfer. */
export const isAdmin = (role: string | null | undefined) => role === 'owner' || role === 'admin'

export type OrgRole = 'owner' | 'admin' | 'member'
export const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'member']
export const isOrgRole = (v: unknown): v is OrgRole => ORG_ROLES.includes(v as OrgRole)

/**
 * The role a user holds in an org by their membership row, with no key or KF admin
 * applied. A fact about someone, not an authorization answer: use memberRole or
 * manageRole for the caller.
 */
export async function roleOfUser(db: Db, orgId: string, userId: string): Promise<string | null> {
  const [m] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, userId)))
    .limit(1)
  return m?.role ?? null
}

/**
 * The role a principal holds in an org before its key's scope caps it: null when its key
 * doesn't reach the org. A key confined to some collections reaches the org only for one
 * of those (`collectionId`).
 */
async function heldRole(
  db: Db,
  p: Principal,
  orgId: string,
  collectionId?: string,
): Promise<string | null> {
  if (!reachesOrg(p, orgId)) return null
  if (p.collectionIds && !(collectionId && p.collectionIds.includes(collectionId))) return null
  // reachesOrg: an org-owned key reaches its own org only.
  if (p.orgId) return 'owner'
  return roleOfUser(db, orgId, p.userId)
}

/**
 * The caller's role in an org as a member, capped by its key (capRole); null for anyone
 * else. With `write`, a read-only key is no one: for routes that change something.
 */
export async function memberRole(
  c: Context<AppEnv>,
  orgId: string,
  opts: { write?: boolean } = {},
): Promise<string | null> {
  const p = c.var.principal
  if (!p || (opts.write && p.scope === 'read')) return null
  return capRole(p, await heldRole(c.var.ports.db, p, orgId))
}

/** Whether the caller is signed in, or uses their own unscoped admin key. */
export function inPerson(p: Principal | null): p is Principal {
  if (!p || p.orgId || p.onlyOrgId || p.collectionIds) return false
  return p.scope === 'session' || p.scope === 'admin'
}

/**
 * Whether the caller is a KF admin acting in person (inPerson). The cached profile
 * screens everyone else out without a call to KF Auth; a cached admin is confirmed fresh
 * (kf.role), so a revoked admin is refused at once while KF Auth answers. When it can't
 * (down, or the user's token refused), kf.role falls back to a role read in the last 30 s,
 * so a revocation then takes up to 30 s; with none that recent, refused.
 */
async function actsAsKfAdmin(c: Context<AppEnv>): Promise<boolean> {
  const p = c.var.principal
  const kf = c.var.kf
  if (!kf || !inPerson(p)) return false
  const { cache, waitUntil } = c.var.ports
  const cached = await kf.profile(p.userId, { cache, waitUntil })
  if (cached?.role !== 'admin') return false
  return (await kf.role(p.userId)) === 'admin'
}

/**
 * The role the caller manages an org's settings with (`role`): their member role
 * (memberRole, write), or 'owner' for a KF admin acting in person. `member` is the member
 * role alone, for a setting that shows the org's private data. Only routes that manage
 * the org's settings call this; nothing that reads its data does. KF Auth is asked only
 * when membership gives less than owner. A KF admin's change is logged.
 */
export async function manageRole(
  c: Context<AppEnv>,
  orgId: string,
): Promise<{ role: string | null; member: string | null; kfAdmin: boolean }> {
  const member = await memberRole(c, orgId, { write: true })
  if (member === 'owner' || !(await actsAsKfAdmin(c)))
    return { role: member, member, kfAdmin: false }
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD')
    console.log({
      event: 'kf-admin.org',
      user: c.var.principal!.userId,
      org: orgId,
      method: c.req.method,
      path: c.req.path,
      memberRole: member,
    })
  return { role: 'owner', member, kfAdmin: true }
}

/**
 * The caller's role in each org they're a member of, capped by their key: memberRole for
 * every org at once. Empty for anyone else or a key confined to some collections.
 */
export async function memberRoles(db: Db, p: Principal | null): Promise<Map<string, string>> {
  const roles = new Map<string, string>()
  if (!p || p.collectionIds) return roles
  if (p.orgId) return roles.set(p.orgId, capRole(p, 'owner')!)
  const rows = await db
    .select({ org: schema.member.organizationId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, p.userId))
  for (const r of rows) if (reachesOrg(p, r.org)) roles.set(r.org, capRole(p, r.role)!)
  return roles
}

/**
 * The orgs whose private data the caller reads as a member: none for anyone else or a key
 * confined to some collections, its own org for an org's key, only the one a key was made
 * for. A list: for a short `includes`.
 */
export async function memberOrgIds(db: Db, p: Principal | null): Promise<string[]> {
  if (!p || p.collectionIds) return []
  if (p.orgId) return [p.orgId]
  const rows = await db
    .select({ id: schema.member.organizationId })
    .from(schema.member)
    .where(eq(schema.member.userId, p.userId))
  return rows.map((r) => r.id).filter((id) => reachesOrg(p, id))
}

/**
 * memberOrgIds as a SQL subquery, `(…)`, for `IN`: D1 binds at most 100 parameters, and a
 * person can belong to more orgs. Null when there are none.
 */
export function memberOrgsSql(p: Principal | null): SQL | null {
  if (!p || p.collectionIds) return null
  if (p.orgId) return sql`(${p.orgId})`
  const only = p.onlyOrgId ? sql` AND ${schema.member.organizationId} = ${p.onlyOrgId}` : sql``
  return sql`(SELECT ${schema.member.organizationId} FROM ${schema.member} WHERE ${schema.member.userId} = ${p.userId}${only})`
}

/**
 * 403 for a key confined to some collections, on a route that manages a
 * collection (visibility, deletion, transfer, webhooks, placements, ARKs); null
 * for anyone else. capRole already keeps such a key from an admin's role; this
 * says why.
 */
export function keyCannotManage(c: Context<AppEnv>): Response | null {
  return c.var.principal?.collectionIds
    ? jsonError(c, 403, 'This key cannot manage collections')
    : null
}

/**
 * Whether a key reaches an organization at all. A key limited to one (an org-owned key's
 * org, or the org a person's key was made for) reaches no other; a session, or a key with
 * no such limit, reaches any. What the caller may do there is still their membership's.
 */
export const reachesOrg = (p: Principal, orgId: string) =>
  (p.orgId ?? p.onlyOrgId ?? orgId) === orgId

export interface CollectionAccess {
  collection: typeof schema.collections.$inferSelect
  owner: typeof schema.organization.$inferSelect
  /** Members of the owning org read both sets. */
  isMember: boolean
  /**
   * The member's role in the owning org ('owner' | 'admin' | 'member'), when a
   * member, capped by the key's scope (capRole).
   */
  role: string | null
  canRead: boolean
  canWrite: boolean
  /** Which sets this caller may read. */
  sets: ('public' | 'private')[]
}

/** The id form of a collection URL, `<base>/_/<collectionId>` (spec 11.3.1); `_` is never a slug. */
export const ID_OWNER = '_'

/**
 * Which collection `<owner>/<slug>` names (spec 11.3.1): `_` and a collection id,
 * or an owner handle and the collection's slug. Owners are named here by their
 * hosted handle, the org slug. A DID (`did:…`) or a domain handle (a dot) names
 * no org yet: no org has one, so either is a 404.
 */
function collectionWhere(owner: string, slug: string) {
  if (owner === ID_OWNER) return eq(schema.collections.id, slug)
  if (owner.startsWith('did:') || owner.includes('.')) return null
  return and(eq(schema.organization.slug, owner), eq(schema.collections.slug, slug))
}

export async function collectionAccess(
  db: Db,
  principal: Principal | null,
  owner: string,
  slug: string,
): Promise<CollectionAccess | null> {
  const where = collectionWhere(owner, slug)
  if (!where) return null
  const [row] = await db
    .select({ collection: schema.collections, owner: schema.organization })
    .from(schema.collections)
    .innerJoin(schema.organization, eq(schema.organization.id, schema.collections.organizationId))
    .where(where)
    .limit(1)
  if (!row || row.collection.deletedAt) return null

  // Membership only: a KF admin who isn't a member reads as the public does.
  const held = principal ? await heldRole(db, principal, row.owner.id, row.collection.id) : null
  const isMember = held !== null
  const role = principal ? capRole(principal, held) : null
  const canRead = row.collection.public || isMember
  const canWrite = isMember && principal !== null && principal.scope !== 'read'
  return {
    ...row,
    isMember,
    role,
    canRead,
    canWrite,
    sets: isMember ? ['public', 'private'] : ['public'],
  }
}

export const jsonError = (
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 451 | 500 | 503,
  error: string,
  extra: Record<string, unknown> = {},
) => c.json({ error, statusCode: status, ...extra }, status)

/**
 * Resolve `:owner/:slug` for a request: an owner handle and slug, or `_` and a
 * collection id. A collection the caller can't read is a 404, so private
 * collections don't leak their existence.
 */
export async function requireCollection(
  c: Context<AppEnv>,
  need: 'read' | 'write',
): Promise<CollectionAccess | Response> {
  const owner = c.req.param('owner') ?? ''
  const slug = c.req.param('slug') ?? ''
  const resolve = () => collectionAccess(c.var.ports.db, c.var.principal, owner, slug)
  // A page's in-process calls resolve each collection once (app.ts PageContext).
  const memo = c.var.page?.access
  const key = `${owner}/${slug}`
  if (memo && !memo.has(key)) memo.set(key, resolve())
  const access = (await (memo?.get(key) ?? resolve())) as CollectionAccess | null
  if (!access || !access.canRead) return jsonError(c, 404, 'Collection not found')
  if (need === 'write' && !access.canWrite) {
    return c.var.principal
      ? jsonError(c, 403, 'Not authorized')
      : jsonError(c, 401, 'Authentication required')
  }
  // Usage on this request is billed to the collection's owner (billing/usage.ts).
  c.var.meter.collection = { id: access.collection.id, accountId: access.owner.id }
  return access
}
