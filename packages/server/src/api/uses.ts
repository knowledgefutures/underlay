/**
 * Uses: what people built using collections, listed under the collections' Used by
 * (planning: used-by.md; who sees and manages what is in uses/uses.ts).
 *
 *   GET    /api/uses                               My uses: the caller's (made or managed)
 *   POST   /api/uses                               declare one (below)
 *   GET    /api/uses/:id
 *   PATCH  /api/uses/:id                           the same fields, each optional
 *   DELETE /api/uses/:id
 *   POST   /api/uses/:id/image                     multipart/form-data, one image file
 *   DELETE /api/uses/:id/image                     back to the link's social image, if any
 *   GET    /api/collections/:owner/:slug/used-by   a collection's Used by
 *   GET    /api/accounts/:slug/used-by             an org's Used by, its pins and count
 *                                                  (?only=pinned: just the pins' uses)
 *   GET    /api/accounts/:slug/uses                Our uses: those made for the org (members)
 *   PUT    /api/accounts/:slug/pinned-uses         {pinned: [use id]} (owners and admins)
 *   PUT    /api/accounts/:slug/hidden-uses/:id     hide a third party's use from the org's
 *   DELETE /api/accounts/:slug/hidden-uses/:id     page and collections, or show it again
 *   POST   /api/uses/:id/claim                     take over one whose manager left the org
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
 * A use's webhook (webhooks/uses.ts) is sent when one of its collections publishes a version
 * of a kind it asked for (the major, minor, and patch flags, all false by default). Its
 * secret comes back once, as `webhookSecret`, when the first URL is set or it's rotated.
 * Only the use's manager sets where it sends or rotates its secret: its deliveries carry
 * news of every collection the manager can read, which an org admin may not be able to.
 * Admins may pause or remove it, and see its deliveries with unreadable collections unnamed.
 *
 * Declaring and managing take a session or an unscoped personal key (requireUser): a use
 * is made by a person. Each collection named must be one the caller can read, so a
 * declaration can't probe for private collections; listing one grants nothing.
 */
import { and, count, desc, eq, inArray, isNull } from 'drizzle-orm'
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
  isManager,
  MAX_PINNED_USES,
  MAX_USE_COLLECTIONS,
  MAX_USE_DESCRIPTION,
  MAX_USE_LINK,
  MAX_USE_NAME,
  MAX_USES_PER_PERSON,
  needsClaim,
  orgUsedBy,
  pinnedAmong,
  rolesOf,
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

/**
 * The collections a body names, resolved and checked: each one the caller can read, no
 * repeats. A map of collection id to its notify flags, or the error response.
 */
async function resolveCollections(
  c: Context<AppEnv>,
  v: Viewer,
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
    out.set(col.id, w.flags)
  }
  return out
}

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
    const cols = await resolveCollections(c, v, body.collections)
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
        managedBy: userId,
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
    if (body.org !== undefined) {
      const orgId = await resolveOrg(c, v, body.org)
      if (orgId instanceof Response) return orgId
      if (orgId !== u.organizationId) {
        // Who it's for is its manager's call: an org's admins may not move a member's use
        // to another org, where its manager would lose it.
        if (!isManager(v, u))
          return jsonError(c, 403, "Only the use's manager can change who it's for")
        // A use for nobody is its maker's own.
        if (orgId === null && userId !== u.madeBy)
          return jsonError(c, 403, "Only the use's maker can take it out of the organization")
        set.organizationId = orgId
      }
    }
    const hook = webhookFields(c, body)
    if (hook instanceof Response) return hook
    let newSecret: string | null = null
    // Where it sends is its manager's call alone (isManager); others may remove or pause it.
    if (hook.webhookUrl && hook.webhookUrl !== u.webhookUrl && !isManager(v, u))
      return jsonError(c, 403, "Only the use's manager can change where its webhook sends")
    if (hook.webhookUrl !== undefined && hook.webhookUrl !== u.webhookUrl) {
      set.webhookUrl = hook.webhookUrl
      if (hook.webhookUrl && !u.webhookSecret)
        set.webhookSecret = newSecret = generateWebhookSecret()
      if (!hook.webhookUrl) set.webhookSecret = null
    }
    if (hook.webhookEnabled !== undefined) set.webhookEnabled = hook.webhookEnabled
    let cols: Map<string, Flags> | null = null
    if (body.collections !== undefined) {
      const r = await resolveCollections(c, v, body.collections)
      if (r instanceof Response) return r
      cols = r
      // Collections the editor can't read stay as they were: an org admin editing a use
      // can't see, and so mustn't drop, a private collection elsewhere that its maker listed.
      const kept = await c.var.ports.db
        .select({ l: schema.useCollections, c: schema.collections })
        .from(schema.useCollections)
        .innerJoin(
          schema.collections,
          eq(schema.collections.id, schema.useCollections.collectionId),
        )
        .where(eq(schema.useCollections.useId, u.id))
      for (const k of kept)
        if (!canReadCollection(v.roles, k.c) && !r.has(k.c.id))
          r.set(k.c.id, { major: k.l.major, minor: k.l.minor, patch: k.l.patch })
      if (r.size > MAX_USE_COLLECTIONS)
        return jsonError(c, 422, `A use may list at most ${MAX_USE_COLLECTIONS} collections`)
    }
    // The use and its collections in one batch, so a failure changes neither.
    const { db } = c.var.ports
    if (Object.keys(set).length || cols)
      await db.batch([
        db
          .update(schema.uses)
          .set({ ...set, updatedAt: new Date() })
          .where(eq(schema.uses.id, u.id)),
        ...(cols ? collectionWrites(db, u.id, cols) : []),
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
    if (!isManager(m.v, m.u))
      return jsonError(c, 403, "Only the use's manager can see or change its secret")
    const secret = generateWebhookSecret()
    await c.var.ports.db
      .update(schema.uses)
      .set({ webhookSecret: secret, updatedAt: new Date() })
      .where(eq(schema.uses.id, m.u.id))
    return c.json({ ok: true, webhookSecret: secret })
  })

  // A signed ping, logged as a delivery.
  app.post('/api/uses/:id/webhook/test', async (c) => {
    const m = await managedUse(c)
    if (m instanceof Response) return m
    if (!m.u.webhookUrl) return jsonError(c, 409, 'This use has no webhook')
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
    await c.var.ports.jobs.enqueue({ type: 'uses.deliver', deliveryId: d!.id })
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
        // A collection the caller can't read (an admin looking at a member's use) stays
        // unnamed, as on the use's page.
        const shown = !!col && !!owner && canReadCollection(m.v.roles, col)
        return {
          id: d.id,
          event: d.event,
          collection: shown ? `${owner}/${col.slug}` : null,
          private: !!d.collectionId && !shown,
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

  app.post('/api/uses/:id/deliveries/:deliveryId/retry', async (c) => {
    const m = await managedUse(c)
    if (m instanceof Response) return m
    const [d] = await c.var.ports.db
      .update(schema.useDeliveries)
      .set({ status: 'pending', attempts: 0 })
      .where(
        and(
          eq(schema.useDeliveries.id, c.req.param('deliveryId')),
          eq(schema.useDeliveries.useId, m.u.id),
        ),
      )
      .returning({ id: schema.useDeliveries.id })
    if (!d) return jsonError(c, 404, 'Not found')
    await c.var.ports.jobs.enqueue({ type: 'uses.deliver', deliveryId: d.id })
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

  // Takeover: a use made for an org whose manager is no longer one of its members (they
  // left, were removed, or deleted their account) is flagged for the org's admins, and one
  // takes it over. It then follows the admin's access: its private listings and webhooks
  // come back for what they can read.
  app.post('/api/uses/:id/claim', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const v = await viewer(c)
    const u = await loadUse(c, v)
    if (u instanceof Response) return u
    if (!u.organizationId || !isAdmin(v.roles.get(u.organizationId) ?? null))
      return jsonError(c, 403, "Only the organization's owners and admins can take a use over")
    const managers = await rolesOf(c.var.ports.db, [u.managedBy])
    if (!needsClaim(u, managers.get(u.managedBy)))
      return jsonError(c, 409, 'Its manager is still a member of the organization')
    // Only if nobody else took it over meanwhile.
    const done = await c.var.ports.db
      .update(schema.uses)
      .set({ managedBy: userId, takenOverAt: new Date(), updatedAt: new Date() })
      .where(and(eq(schema.uses.id, u.id), eq(schema.uses.managedBy, u.managedBy)))
      .returning({ id: schema.uses.id })
    if (done.length === 0) return jsonError(c, 409, 'Someone else took it over first')
    return c.json(await viewOne(c, v, u.id))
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
        await db
          .insert(schema.useHides)
          .values({ organizationId: org.id, useId: u.id, hiddenBy: userId })
          .onConflictDoNothing()
        // A hidden use can't stay pinned.
        if (org.pinnedUses?.includes(u.id))
          await db
            .update(schema.organization)
            .set({ pinnedUses: org.pinnedUses.filter((id) => id !== u.id) })
            .where(eq(schema.organization.id, org.id))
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
