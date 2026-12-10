/**
 * Uses: what people built using collections, listed under the collections' Used by
 * (planning: used-by.md; who sees and manages what is in uses/uses.ts).
 *
 *   GET    /api/uses                               My uses: those the caller declared
 *   POST   /api/uses                               declare one (below)
 *   GET    /api/uses/:id
 *   PATCH  /api/uses/:id                           the same fields, each optional
 *   DELETE /api/uses/:id
 *   POST   /api/uses/:id/image                     multipart/form-data, one image file
 *   DELETE /api/uses/:id/image                     back to the link's social image, if any
 *   GET    /api/collections/:owner/:slug/used-by   a collection's Used by
 *   GET    /api/accounts/:slug/used-by             an org's Used by, its pins and count
 *                                                  (?only=pinned: just the pins' uses)
 *   GET    /api/accounts/:slug/uses                Our uses: the org's own (members)
 *   PUT    /api/accounts/:slug/pinned-uses         {pinned: [use id]} (owners and admins)
 *   PUT    /api/accounts/:slug/hidden-uses/:id     hide a third party's use from the org's
 *   DELETE /api/accounts/:slug/hidden-uses/:id     page and collections, or show it again
 *   POST   /api/uses/:id/webhook/secret            rotate: a new secret, shown once
 *   POST   /api/uses/:id/webhook/test              a signed ping, logged as a delivery
 *   GET    /api/uses/:id/deliveries?limit
 *   POST   /api/uses/:id/deliveries/:deliveryId/retry
 *
 * The body of a declaration:
 *
 *   {name, description?, link?, public?, org?: slug | null,
 *    collections: [{collection: "owner/slug", major?, minor?, patch?}],
 *    webhookUrl?: url | null, webhookEnabled?}
 *
 * A use is owned by an org (`org`), or else by the person who declared it, and acts with its
 * owner's access (uses/uses.ts): an org's use lists public collections and the org's own,
 * a person's those they can read. Each collection named must be one the owner can read, so a
 * declaration can't probe for private collections; listing one grants nothing. Changing
 * `org` hands the use to another owner, who must be able to read every collection it lists;
 * its webhook then gets a new secret (returned once) and its delivery log is cleared.
 *
 * A use's webhook (webhooks/uses.ts) is sent when one of its collections publishes a version
 * of a kind it asked for (the major, minor, and patch flags, all false by default). Its
 * secret comes back once, as `webhookSecret`, when the first URL is set, the use changes
 * owner, or the secret is rotated.
 *
 * Declaring and managing take a session or an unscoped personal key (requireUser): a use
 * is made by a person. An org's owners and admins manage its uses; a person, their own.
 */
import { and, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { chunks } from '../db/chunks.js'
import * as schema from '../db/schema.js'
import { deleteOwnedAvatar } from '../lib/avatars.js'
import type { Db } from '../ports.js'
import { useImageFolder, useImageOwner } from '../uses/social-image.js'
import {
  BUMPS,
  canManageUse,
  canReadCollection,
  canSeeUse,
  collectionUsedBy,
  forgetUses,
  hideableFrom,
  MAX_PINNED_USES,
  MAX_USE_COLLECTIONS,
  MAX_USE_DESCRIPTION,
  MAX_USE_LINK,
  MAX_USE_NAME,
  MAX_USES_PER_PERSON,
  orgUsedBy,
  ownerCanList,
  pinnedAmong,
  type Use,
  usesOfOrg,
  usesOfPerson,
  usedByViews,
  useViews,
  type Viewer,
  viewerOf,
} from '../uses/uses.js'
import { generateWebhookSecret, validateWebhookUrl } from '../webhooks/webhooks.js'
import { isAdmin, jsonError, requireCollection } from './access.js'
import { orgBySlug, requireUser } from './accounts.js'
import { assetsOr503, AVATAR_MAX_BYTES, storeUploadedImage } from './avatars.js'
import { isStarred } from './stars.js'

/** A use's uploaded image shows as a card's 1.91:1 picture: a 1200px-wide JPEG fits. */
export const USE_IMAGE_MAX_BYTES = 2 * AVATAR_MAX_BYTES

type Flags = { major: boolean; minor: boolean; patch: boolean }
type Body = Record<string, unknown>

const viewer = (c: Context<AppEnv>) => viewerOf(c.var.ports.db, c.var.principal)

/** The use, when the caller may see it; otherwise a 404. */
async function loadUse(c: Context<AppEnv>, v: Viewer): Promise<Use | Response> {
  const [u] = await c.var.ports.db
    .select()
    .from(schema.uses)
    .where(eq(schema.uses.id, c.req.param('id') ?? ''))
    .limit(1)
  if (!u || !canSeeUse(v, u)) return jsonError(c, 404, 'Use not found')
  return u
}

/** A clean text field: trimmed, empty is none, capped. undefined when absent. */
function text(
  body: Body,
  key: string,
  max: number,
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  const v = body[key]
  if (v === undefined) return { ok: true, value: undefined }
  if (v !== null && typeof v !== 'string') return { ok: false, error: `${key} must be a string` }
  const t = (v ?? '').trim()
  if (t.length > max) return { ok: false, error: `${key} must be at most ${max} characters` }
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(t))
    return { ok: false, error: `${key} must not contain control characters` }
  return { ok: true, value: t || null }
}

/** A link a page may point at: http or https only (never `javascript:`). */
function linkProblem(link: string): string | null {
  try {
    const u = new URL(link)
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      return 'link must start with http:// or https://'
    return null
  } catch {
    return 'link must be a web address, like https://example.org'
  }
}

/** Test pings one use may send a minute. */
const MAX_PINGS_PER_MINUTE = 10

/**
 * The collections a body names, resolved and checked: each one the use's owner can read
 * (the org `orgId`, or else the caller), no repeats. A map of collection id to its notify
 * flags, or the error response.
 */
async function resolveCollections(
  c: Context<AppEnv>,
  v: Viewer,
  orgId: string | null,
  raw: unknown,
): Promise<Map<string, Flags> | Response> {
  if (!Array.isArray(raw) || raw.length === 0)
    return jsonError(c, 422, 'collections must list at least one collection')
  if (raw.length > MAX_USE_COLLECTIONS)
    return jsonError(c, 422, `A use may list at most ${MAX_USE_COLLECTIONS} collections`)
  const wanted: { name: string; owner: string; slug: string; flags: Flags }[] = []
  for (const item of raw) {
    const entry = (typeof item === 'string' ? { collection: item } : item) as Body | null
    const name = entry?.collection
    if (typeof name !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(name))
      return jsonError(c, 422, 'Each collection is named "owner/slug"')
    for (const b of BUMPS) {
      if (entry![b] !== undefined && typeof entry![b] !== 'boolean')
        return jsonError(c, 422, `${b} must be true or false`)
    }
    const [owner, slug] = name.split('/') as [string, string]
    const flags = {
      major: entry!.major === true,
      minor: entry!.minor === true,
      patch: entry!.patch === true,
    }
    wanted.push({ name, owner, slug, flags })
  }
  const found = new Map<string, typeof schema.collections.$inferSelect>()
  for (const part of chunks(wanted)) {
    const rows = await c.var.ports.db
      .select({ c: schema.collections, owner: schema.organization.slug })
      .from(schema.collections)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.collections.organizationId))
      .where(
        and(
          inArray(schema.organization.slug, [...new Set(part.map((w) => w.owner))]),
          inArray(schema.collections.slug, [...new Set(part.map((w) => w.slug))]),
          isNull(schema.collections.deletedAt),
        ),
      )
    for (const r of rows) found.set(`${r.owner}/${r.c.slug}`, r.c)
  }
  const out = new Map<string, Flags>()
  for (const w of wanted) {
    const col = found.get(w.name)
    // Unknown and unreadable read the same, so private collections don't leak.
    if (!col || !canReadCollection(v.roles, col))
      return jsonError(c, 422, `No collection ${w.name} that you can read`)
    if (!ownerCanList(orgId, v.roles, col)) return otherOrgsPrivate(c, [w.name])
    out.set(col.id, w.flags)
  }
  return out
}

/** An org's use can't list another org's private collections, whoever declares it. */
const otherOrgsPrivate = (c: Context<AppEnv>, names: string[]) =>
  jsonError(
    c,
    422,
    `An organization's use lists only public collections and the organization's own, not ${names.join(', ')}, which ${names.length === 1 ? 'is' : 'are'} private to another organization. Remove ${names.length === 1 ? 'it' : 'them'}, or make the use yours.`,
  )

/** The org a use may be made for: one the caller owns or administers. */
async function resolveOrg(
  c: Context<AppEnv>,
  v: Viewer,
  raw: unknown,
): Promise<string | null | Response> {
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') return jsonError(c, 422, 'org must be an organization slug')
  const org = await orgBySlug(c, raw)
  if (!org || !isAdmin(v.roles.get(org.id) ?? null))
    return jsonError(c, 403, 'You can declare uses only for organizations you manage')
  return org.id
}

/** The statements that replace a use's collections with `want`, for one batch. */
function collectionWrites(db: Db, useId: string, want: Map<string, Flags>) {
  // Six values a row; D1 binds at most 100 a statement.
  const rows = [...want].map(([collectionId, f]) => ({ useId, collectionId, ...f }))
  return [
    db.delete(schema.useCollections).where(eq(schema.useCollections.useId, useId)),
    ...chunks(rows, 12).map((part) => db.insert(schema.useCollections).values(part)),
  ]
}

/**
 * The webhook fields of a body: `webhookUrl` (a URL, or null for none) and
 * `webhookEnabled`. Only what was given; the error response when one is wrong.
 */
function webhookFields(
  c: Context<AppEnv>,
  body: Body,
): { webhookUrl?: string | null; webhookEnabled?: boolean } | Response {
  const out: { webhookUrl?: string | null; webhookEnabled?: boolean } = {}
  if (body.webhookUrl !== undefined) {
    if (body.webhookUrl === null || body.webhookUrl === '') out.webhookUrl = null
    else if (typeof body.webhookUrl !== 'string')
      return jsonError(c, 422, 'webhookUrl must be a URL or null')
    else {
      const check = validateWebhookUrl(body.webhookUrl.trim(), allowInsecure(c))
      if (!check.ok) return jsonError(c, 422, check.reason)
      out.webhookUrl = check.url
    }
  }
  if (body.webhookEnabled !== undefined) {
    if (typeof body.webhookEnabled !== 'boolean')
      return jsonError(c, 422, 'webhookEnabled must be true or false')
    out.webhookEnabled = body.webhookEnabled
  }
  return out
}

const allowInsecure = (c: Context<AppEnv>) =>
  c.var.config.deployment === 'dev' || c.var.config.deployment === 'test'

/** The use as the viewer sees it, with its webhook's state for those who manage it. */
async function viewOne(c: Context<AppEnv>, v: Viewer, id: string, extra: Body = {}) {
  const { db } = c.var.ports
  const [u] = await db.select().from(schema.uses).where(eq(schema.uses.id, id)).limit(1)
  const view = (await useViews(db, v, u ? [u] : []))[0]
  if (!u || !view) return null
  if (!view.canManage) return view
  const [last] = u.webhookUrl
    ? await db
        .select({ status: schema.useDeliveries.status })
        .from(schema.useDeliveries)
        .where(eq(schema.useDeliveries.useId, u.id))
        .orderBy(desc(schema.useDeliveries.createdAt))
        .limit(1)
    : []
  return {
    ...view,
    webhook: u.webhookUrl
      ? {
          url: u.webhookUrl,
          enabled: u.webhookEnabled,
          lastDeliveryAt: u.lastDeliveryAt,
          lastStatus: last?.status ?? null,
        }
      : null,
    ...extra,
  }
}

/** The use, when the caller may manage it; otherwise the error response. */
async function managedUse(c: Context<AppEnv>): Promise<{ u: Use; v: Viewer } | Response> {
  const userId = requireUser(c, true)
  if (userId instanceof Response) return userId
  const v = await viewer(c)
  const u = await loadUse(c, v)
  if (u instanceof Response) return u
  if (!canManageUse(v, u)) return jsonError(c, 403, 'You cannot change this use')
  return { u, v }
}

export function useRoutes() {
  const app = new Hono<AppEnv>()

  app.get('/api/uses', async (c) => {
    const userId = requireUser(c, false)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const rows = await usesOfPerson(c.var.ports.db, userId)
    return c.json({ uses: await useViews(c.var.ports.db, v, rows) })
  })

  app.post('/api/uses', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const { db } = c.var.ports
    const [made] = await db
      .select({ n: count() })
      .from(schema.uses)
      .where(eq(schema.uses.madeBy, userId))
    if ((made?.n ?? 0) >= MAX_USES_PER_PERSON)
      return jsonError(c, 422, `You can declare at most ${MAX_USES_PER_PERSON} uses`)
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Body
    const name = text(body, 'name', MAX_USE_NAME)
    if (!name.ok) return jsonError(c, 422, name.error)
    if (!name.value) return jsonError(c, 422, 'name is required')
    const description = text(body, 'description', MAX_USE_DESCRIPTION)
    if (!description.ok) return jsonError(c, 422, description.error)
    const linkField = text(body, 'link', MAX_USE_LINK)
    if (!linkField.ok) return jsonError(c, 422, linkField.error)
    const link = linkField.value ?? null
    if (link) {
      const bad = linkProblem(link)
      if (bad) return jsonError(c, 422, bad)
    }
    if (body.public !== undefined && typeof body.public !== 'boolean')
      return jsonError(c, 422, 'public must be true or false')
    const orgId = await resolveOrg(c, v, body.org ?? null)
    if (orgId instanceof Response) return orgId
    const cols = await resolveCollections(c, v, orgId, body.collections)
    if (cols instanceof Response) return cols
    const hook = webhookFields(c, body)
    if (hook instanceof Response) return hook
    const secret = hook.webhookUrl ? generateWebhookSecret() : null

    const id = crypto.randomUUID()
    // The use and its collections in one batch: never a use that lists nothing.
    await db.batch([
      db.insert(schema.uses).values({
        id,
        madeBy: userId,
        organizationId: orgId,
        name: name.value,
        description: description.value ?? null,
        link,
        public: body.public !== false,
        declaredIn: 'form',
        webhookUrl: hook.webhookUrl ?? null,
        webhookSecret: secret,
        webhookEnabled: hook.webhookEnabled ?? true,
      }),
      ...collectionWrites(db, id, cols),
    ])
    if (link) await c.var.ports.jobs.enqueue({ type: 'uses.socialImage', useId: id })
    // The secret is shown this once; rotate it to see a new one.
    return c.json(await viewOne(c, v, id, secret ? { webhookSecret: secret } : {}), 201)
  })

  app.get('/api/uses/:id', async (c) => {
    const v = await viewer(c)
    const u = await loadUse(c, v)
    if (u instanceof Response) return u
    const view = await viewOne(c, v, u.id)
    // The orgs whose page it shows on that the caller may hide it from.
    const hideable = await hideableFrom(c.var.ports.db, v, u)
    const starred =
      c.var.principal?.scope === 'session' &&
      (await isStarred(c.var.ports.db, c.var.principal.userId, 'use', u.id))
    return c.json({ ...view, starred, ...(hideable.length ? { hideableFrom: hideable } : {}) })
  })

  app.patch('/api/uses/:id', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const u = await loadUse(c, v)
    if (u instanceof Response) return u
    if (!canManageUse(v, u)) return jsonError(c, 403, 'You cannot change this use')
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Body
    const set: Partial<typeof schema.uses.$inferInsert> = {}
    const name = text(body, 'name', MAX_USE_NAME)
    if (!name.ok) return jsonError(c, 422, name.error)
    if (name.value === null) return jsonError(c, 422, 'name must not be empty')
    if (name.value !== undefined) set.name = name.value
    const description = text(body, 'description', MAX_USE_DESCRIPTION)
    if (!description.ok) return jsonError(c, 422, description.error)
    if (description.value !== undefined) set.description = description.value
    const link = text(body, 'link', MAX_USE_LINK)
    if (!link.ok) return jsonError(c, 422, link.error)
    if (link.value) {
      const bad = linkProblem(link.value)
      if (bad) return jsonError(c, 422, bad)
    }
    if (link.value !== undefined && link.value !== u.link) {
      set.link = link.value
      set.socialImageCheckedAt = null
      // A social image belongs to the old link; an upload stays.
      if (u.imageSource === 'link') Object.assign(set, { imageUrl: null, imageSource: null })
    }
    if (body.public !== undefined) {
      if (typeof body.public !== 'boolean') return jsonError(c, 422, 'public must be true or false')
      set.public = body.public
    }
    // A new owner: an org the caller manages, or (for its maker only) the maker alone.
    let owner = u.organizationId
    if (body.org !== undefined) {
      const orgId = await resolveOrg(c, v, body.org)
      if (orgId instanceof Response) return orgId
      if (orgId === null && u.organizationId && userId !== u.madeBy)
        return jsonError(c, 403, 'Only the person who declared it can make it theirs alone')
      owner = orgId
    }
    const handedOn = owner !== u.organizationId
    if (handedOn) set.organizationId = owner
    const { db } = c.var.ports

    const hook = webhookFields(c, body)
    if (hook instanceof Response) return hook
    let newSecret: string | null = null
    if (hook.webhookUrl !== undefined && hook.webhookUrl !== u.webhookUrl) {
      set.webhookUrl = hook.webhookUrl
      if (hook.webhookUrl && !u.webhookSecret)
        set.webhookSecret = newSecret = generateWebhookSecret()
      if (!hook.webhookUrl) set.webhookSecret = null
    }
    if (hook.webhookEnabled !== undefined) set.webhookEnabled = hook.webhookEnabled
    // Handed on, its webhook is the new owner's: a fresh secret, shown once.
    const urlAfter = set.webhookUrl === undefined ? u.webhookUrl : set.webhookUrl
    if (handedOn && urlAfter) set.webhookSecret = newSecret = generateWebhookSecret()

    // Its collections, checked against the owner it will have. Those listed now that the
    // owner can no longer read (access lost, or a collection moved) drop when the list is sent.
    let cols: Map<string, Flags> | null = null
    if (body.collections !== undefined) {
      const r = await resolveCollections(c, v, owner, body.collections)
      if (r instanceof Response) return r
      cols = r
    } else if (handedOn) {
      const now = await db
        .select({ c: schema.collections, o: schema.organization.slug })
        .from(schema.useCollections)
        .innerJoin(
          schema.collections,
          eq(schema.collections.id, schema.useCollections.collectionId),
        )
        .innerJoin(
          schema.organization,
          eq(schema.organization.id, schema.collections.organizationId),
        )
        .where(eq(schema.useCollections.useId, u.id))
      const barred = now.filter((r) => !r.c.deletedAt && !ownerCanList(owner, v.roles, r.c))
      if (barred.length) {
        const names = barred.map((r) => `${r.o}/${r.c.slug}`)
        return owner
          ? otherOrgsPrivate(c, names)
          : jsonError(c, 422, `You can't read ${names.join(', ')}. Remove them first.`)
      }
    }

    // The use and its collections in one batch, so a failure changes neither. Handed on, its
    // delivery log goes too: it was the old owner's, and may name what the new one can't read.
    if (Object.keys(set).length || cols)
      await db.batch([
        db
          .update(schema.uses)
          .set({ ...set, updatedAt: new Date() })
          .where(eq(schema.uses.id, u.id)),
        ...(cols ? collectionWrites(db, u.id, cols) : []),
        ...(handedOn
          ? [db.delete(schema.useDeliveries).where(eq(schema.useDeliveries.useId, u.id))]
          : []),
      ])
    if (set.link) await c.var.ports.jobs.enqueue({ type: 'uses.socialImage', useId: u.id })
    if (set.imageUrl === null && u.imageUrl && c.var.ports.publicAssets)
      await deleteOwnedAvatar(c.var.ports.publicAssets, useImageOwner(u.id), u.imageUrl)
    return c.json(await viewOne(c, v, u.id, newSecret ? { webhookSecret: newSecret } : {}))
  })

  // A new secret, shown once; the old one stops signing at once.
  app.post('/api/uses/:id/webhook/secret', async (c) => {
    const m = await managedUse(c)
    if (m instanceof Response) return m
    if (!m.u.webhookUrl) return jsonError(c, 409, 'This use has no webhook')
    const secret = generateWebhookSecret()
    await c.var.ports.db
      .update(schema.uses)
      .set({ webhookSecret: secret, updatedAt: new Date() })
      .where(eq(schema.uses.id, m.u.id))
    return c.json({ ok: true, webhookSecret: secret })
  })

  // A signed ping, logged as a delivery; a few a minute, so it can't be used to flood a URL.
  app.post('/api/uses/:id/webhook/test', async (c) => {
    const m = await managedUse(c)
    if (m instanceof Response) return m
    if (!m.u.webhookUrl) return jsonError(c, 409, 'This use has no webhook')
    const [recent] = await c.var.ports.db
      .select({ n: count() })
      .from(schema.useDeliveries)
      .where(
        and(
          eq(schema.useDeliveries.useId, m.u.id),
          eq(schema.useDeliveries.event, 'ping'),
          gt(schema.useDeliveries.createdAt, new Date(Date.now() - 60_000)),
        ),
      )
    if ((recent?.n ?? 0) >= MAX_PINGS_PER_MINUTE)
      return jsonError(c, 429, `At most ${MAX_PINGS_PER_MINUTE} test pings a minute`)
    const [d] = await c.var.ports.db
      .insert(schema.useDeliveries)
      .values({
        useId: m.u.id,
        event: 'ping',
        payload: {
          event: 'ping',
          use: { id: m.u.id, name: m.u.name },
          collection: null,
          version: null,
          bumpType: null,
          test: true,
        },
      })
      .returning({ id: schema.useDeliveries.id })
    await c.var.ports.jobs.enqueue({ type: 'uses.deliver', deliveryId: d!.id, attempt: 0 })
    return c.json({ ok: true, deliveryId: d!.id })
  })

  app.get('/api/uses/:id/deliveries', async (c) => {
    const m = await managedUse(c)
    if (m instanceof Response) return m
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50))
    const rows = await c.var.ports.db
      .select({
        d: schema.useDeliveries,
        owner: schema.organization.slug,
        col: schema.collections,
      })
      .from(schema.useDeliveries)
      .leftJoin(schema.collections, eq(schema.collections.id, schema.useDeliveries.collectionId))
      .leftJoin(schema.organization, eq(schema.organization.id, schema.collections.organizationId))
      .where(eq(schema.useDeliveries.useId, m.u.id))
      .orderBy(desc(schema.useDeliveries.createdAt))
      .limit(limit)
    return c.json({
      deliveries: rows.map(({ d, owner, col }) => {
        // A collection the caller can't read (one that moved to another org, say) stays
        // unnamed, as on the use's page.
        const shown = !!col && !!owner && canReadCollection(m.v.roles, col)
        return {
          id: d.id,
          event: d.event,
          collection: shown ? `${owner}/${col.slug}` : null,
          private: !!col && !shown,
          semver: shown ? d.semver : null,
          bumpType: d.bumpType,
          status: d.status,
          attempts: d.attempts,
          responseCode: d.responseCode,
          error: d.error,
          durationMs: d.durationMs,
          createdAt: d.createdAt,
          deliveredAt: d.deliveredAt,
        }
      }),
    })
  })

  // Send one again, from its first attempt. Not while it's waiting to be sent: one at a time,
  // and a retry already scheduled is dropped (deliverToUse skips a job for an older attempt).
  app.post('/api/uses/:id/deliveries/:deliveryId/retry', async (c) => {
    const m = await managedUse(c)
    if (m instanceof Response) return m
    const where = and(
      eq(schema.useDeliveries.id, c.req.param('deliveryId') ?? ''),
      eq(schema.useDeliveries.useId, m.u.id),
    )
    const [d] = await c.var.ports.db
      .update(schema.useDeliveries)
      .set({ status: 'pending', attempts: 0, nextAttemptAt: null })
      .where(and(where, sql`${schema.useDeliveries.status} != 'pending'`))
      .returning({ id: schema.useDeliveries.id })
    if (!d) {
      const [exists] = await c.var.ports.db
        .select({ id: schema.useDeliveries.id })
        .from(schema.useDeliveries)
        .where(where)
      return exists ? jsonError(c, 409, 'It is waiting to be sent') : jsonError(c, 404, 'Not found')
    }
    await c.var.ports.jobs.enqueue({ type: 'uses.deliver', deliveryId: d.id, attempt: 0 })
    return c.json({ ok: true, status: 'pending' })
  })

  app.delete('/api/uses/:id', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const u = await loadUse(c, v)
    if (u instanceof Response) return u
    if (!canManageUse(v, u)) return jsonError(c, 403, 'You cannot delete this use')
    // Its collections, hides and deliveries cascade; stars and images go after.
    await c.var.ports.db.delete(schema.uses).where(eq(schema.uses.id, u.id))
    await forgetUses(c.var.ports, [u.id])
    return c.json({ ok: true })
  })

  app.post('/api/uses/:id/image', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const u = await loadUse(c, v)
    if (u instanceof Response) return u
    if (!canManageUse(v, u)) return jsonError(c, 403, 'You cannot change this use')
    const assets = assetsOr503(c)
    if (assets instanceof Response) return assets
    const url = await storeUploadedImage(c, assets, useImageFolder(u.id), USE_IMAGE_MAX_BYTES)
    if (url instanceof Response) return url
    await c.var.ports.db
      .update(schema.uses)
      .set({ imageUrl: url, imageSource: 'upload', updatedAt: new Date() })
      .where(eq(schema.uses.id, u.id))
    if (u.imageUrl && u.imageUrl !== url)
      await deleteOwnedAvatar(assets, useImageOwner(u.id), u.imageUrl)
    return c.json({ ok: true, imageUrl: url })
  })

  app.delete('/api/uses/:id/image', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const u = await loadUse(c, v)
    if (u instanceof Response) return u
    if (!canManageUse(v, u)) return jsonError(c, 403, 'You cannot change this use')
    await c.var.ports.db
      .update(schema.uses)
      .set({ imageUrl: null, imageSource: null, updatedAt: new Date() })
      .where(eq(schema.uses.id, u.id))
    if (u.imageUrl && c.var.ports.publicAssets)
      await deleteOwnedAvatar(c.var.ports.publicAssets, useImageOwner(u.id), u.imageUrl)
    // Without an upload, the link's social image again, if it has one.
    if (u.link) await c.var.ports.jobs.enqueue({ type: 'uses.socialImage', useId: u.id })
    return c.json({ ok: true })
  })

  app.get('/api/collections/:owner/:slug/used-by', async (c) => {
    const access = await requireCollection(c, 'read')
    if (access instanceof Response) return access
    const v = await viewer(c)
    const list = await collectionUsedBy(c.var.ports.db, v, access.collection)
    return c.json({ uses: await usedByViews(c.var.ports.db, v, list) })
  })

  app.get('/api/accounts/:slug/used-by', async (c) => {
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    const v = await viewer(c)
    const list = await orgUsedBy(c.var.ports.db, v, org.id)
    const pinned = pinnedAmong(org.pinnedUses, list)
    // ?only=pinned: what the page's overview shows, the pins and a count, not the list.
    const only = c.req.query('only') === 'pinned' ? { ...list, uses: pinned } : list
    return c.json({
      count: list.uses.length,
      uses: await usedByViews(c.var.ports.db, v, only),
      pinned: pinned.map((u) => u.id),
    })
  })

  app.get('/api/accounts/:slug/uses', async (c) => {
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    const v = await viewer(c)
    if (!v.roles.has(org.id)) return jsonError(c, 404, 'Organization not found')
    const rows = await usesOfOrg(c.var.ports.db, org.id)
    return c.json({ uses: await useViews(c.var.ports.db, v, rows) })
  })

  // Hiding a third party's use from the org's page and its collections' Used by tabs:
  // display only (used-by.md, decided 2026-12-10). The org's own uses can't be hidden.
  for (const hide of [true, false]) {
    const route = '/api/accounts/:slug/hidden-uses/:id'
    const handler = async (c: Context<AppEnv>) => {
      const userId = requireUser(c, true)
      if (userId instanceof Response) return userId
      const org = await orgBySlug(c, c.req.param('slug') ?? '')
      if (!org) return jsonError(c, 404, 'Organization not found')
      const v = await viewer(c)
      if (!isAdmin(v.roles.get(org.id) ?? null))
        return jsonError(c, 403, "Must be an owner or admin to change the organization's page")
      const u = await loadUse(c, v)
      if (u instanceof Response) return u
      if (u.organizationId === org.id)
        return jsonError(c, 422, "The organization's own uses can't be hidden: make it private")
      const { db } = c.var.ports
      if (hide && !(await hideableFrom(db, v, u)).some((o) => o.slug === org.slug))
        return jsonError(c, 422, "This use isn't built using the organization's collections")
      if (hide) {
        // A hidden use can't stay pinned: unpinned in SQL, so a pin change saved meanwhile
        // isn't overwritten with what this request read.
        const pins = schema.organization.pinnedUses
        await db.batch([
          db
            .insert(schema.useHides)
            .values({ organizationId: org.id, useId: u.id, hiddenBy: userId })
            .onConflictDoNothing(),
          db
            .update(schema.organization)
            .set({
              pinnedUses: sql`(select json_group_array(value) from json_each(${pins}) where value != ${u.id})`,
            })
            .where(
              and(
                eq(schema.organization.id, org.id),
                sql`exists (select 1 from json_each(${pins}) where value = ${u.id})`,
              ),
            ),
        ])
      } else {
        await db
          .delete(schema.useHides)
          .where(and(eq(schema.useHides.organizationId, org.id), eq(schema.useHides.useId, u.id)))
      }
      return c.json({ ok: true, hidden: hide })
    }
    if (hide) app.put(route, handler)
    else app.delete(route, handler)
  }

  app.put('/api/accounts/:slug/pinned-uses', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    const v = await viewer(c)
    if (!isAdmin(v.roles.get(org.id) ?? null))
      return jsonError(c, 403, "Must be an owner or admin to change the organization's page")
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Body
    const pinned = body.pinned
    if (
      !Array.isArray(pinned) ||
      pinned.length > MAX_PINNED_USES ||
      pinned.some((id) => typeof id !== 'string') ||
      new Set(pinned).size !== pinned.length
    )
      return jsonError(c, 422, `pinned must be up to ${MAX_PINNED_USES} use ids`)
    // Any use the org's page lists, as its members see it: other people's too.
    const list = await orgUsedBy(c.var.ports.db, v, org.id)
    const listed = new Set(list.uses.map((u) => u.id))
    if (pinned.some((id) => !listed.has(id as string)))
      return jsonError(
        c,
        422,
        "pinned may name only uses built using this organization's collections",
      )
    if (pinned.some((id) => list.hidden.has(id as string)))
      return jsonError(c, 422, 'A hidden use cannot be pinned')
    await c.var.ports.db
      .update(schema.organization)
      .set({ pinnedUses: pinned as string[] })
      .where(eq(schema.organization.id, org.id))
    return c.json({ ok: true, pinned })
  })

  return app
}
