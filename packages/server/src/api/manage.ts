/**
 * Creating and changing collections (v1 shapes).
 *
 *   POST   /api/accounts/:owner/collections            {slug, name?, description?, public?, id?}
 *   PATCH  /api/collections/:owner/:slug               {name?, slug?, public?}
 *   DELETE /api/collections/:owner/:slug
 *   POST   /api/collections/:owner/:slug/transfer      {targetOrgSlug}
 *   POST   /api/collections/:owner/:slug/fork          {targetOrg, slug?}
 *   POST   /api/collections/:owner/:slug/metadata      {...metadata patch}
 *
 * Collection settings are mutable rows; nothing here rewrites version data.
 * A metadata edit is a new version that reuses every set: one root object.
 */
import { v3 } from '@underlay/protocol'
import { and, count, eq, inArray, ne, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { fenced } from '../cleanup/fence.js'
import { isUniqueViolation } from '../db/errors.js'
import * as schema from '../db/schema.js'
import { validateCollectionSlug } from '../lib/slug.js'
import { queueMirrors } from '../locations/mirror.js'
import { headBase } from '../push/delta.js'
import { headView, metadataOf } from '../v3/catalog.js'
import { commitV3Metadata } from '../v3/commit.js'
import { commitVersion } from '../versions/commit.js'
import { createCollectionRows, forkCollection } from '../versions/fork.js'
import { isAdmin, jsonError, keyCannotManage, memberRole, requireCollection } from './access.js'
import { arkTombstoneFor, ensureCollectionArk } from './ark.js'
import { readJson } from './body.js'

/** A metadata patch, like a push's opening body, is at most 8 MB. */
const MAX_METADATA_BODY = 8 * 1024 * 1024

/**
 * The org named `orgSlug` and the caller's role in it as a member, for a change (null when
 * not a member, or a read-only key). Membership only: these routes reach the org's data.
 */
export async function membership(c: Context<AppEnv>, orgSlug: string) {
  const [org] = await c.var.ports.db
    .select()
    .from(schema.organization)
    .where(eq(schema.organization.slug, orgSlug))
    .limit(1)
  if (!org) return { org: null, role: null }
  return { org, role: await memberRole(c, org.id, { write: true }) }
}

export { isAdmin }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function manageRoutes() {
  const app = new Hono<AppEnv>()

  app.post('/api/accounts/:owner/collections', async (c) => {
    if (!c.var.principal) return jsonError(c, 401, 'Authentication required')
    const { org, role } = await membership(c, c.req.param('owner'))
    if (!org) return jsonError(c, 404, 'Org not found')
    if (!role) return jsonError(c, 403, 'Forbidden')
    const body = (await c.req.json().catch(() => null)) as {
      slug?: unknown
      name?: unknown
      description?: unknown
      public?: unknown
      id?: unknown
    } | null
    // A client that built commits before the collection existed here (the Underlay CLI's
    // `underlay new`) names the id they carry. A v3 id, never one in use or used before.
    let id: string | undefined
    if (body?.id !== undefined) {
      if (typeof body.id !== 'string' || !UUID.test(body.id))
        return jsonError(c, 422, '"id" must be a UUID')
      if (c.var.ports.stores.newCollections !== 'v3')
        return jsonError(c, 422, 'A chosen id is only for v3 collections')
      const [[used], [buried], page] = await Promise.all([
        c.var.ports.db
          .select({ id: schema.collections.id })
          .from(schema.collections)
          .where(eq(schema.collections.id, body.id))
          .limit(1),
        c.var.ports.db
          .select({ id: schema.collectionTombstones.collectionId })
          .from(schema.collectionTombstones)
          .where(eq(schema.collectionTombstones.collectionId, body.id))
          .limit(1),
        c.var.ports.stores.v3.list(v3.collectionPrefix(body.id)),
      ])
      if (used || buried || page.keys.length > 0)
        return jsonError(c, 409, 'That collection id is taken')
      id = body.id
    }
    const slugError = validateCollectionSlug(body?.slug)
    if (slugError) return jsonError(c, 422, slugError)
    const slug = body!.slug as string
    const [taken] = await c.var.ports.db
      .select({ id: schema.collections.id })
      .from(schema.collections)
      .where(and(eq(schema.collections.organizationId, org.id), eq(schema.collections.slug, slug)))
      .limit(1)
    if (taken) return jsonError(c, 409, 'Collection already exists')
    const name =
      typeof body?.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 200) : slug
    const description =
      typeof body?.description === 'string' && body.description.trim()
        ? body.description.trim().slice(0, 1000)
        : null
    let col: Awaited<ReturnType<typeof createCollectionRows>>
    try {
      col = await createCollectionRows(c.var.ports, {
        organizationId: org.id,
        slug,
        name,
        public: body?.public === true,
        ...(description ? { summary: { description } } : {}),
        ...(id ? { id } : {}),
      })
    } catch (err) {
      // Another request created the slug since the check above.
      if (isUniqueViolation(err)) return jsonError(c, 409, 'Collection already exists')
      throw err
    }
    // Every new collection gets an ARK, as in v1.
    await ensureCollectionArk(c.var.ports.db, { id: col.id, organizationId: org.id })
    return c.json({ id: col.id, owner: org.slug, slug, name }, 201)
  })

  app.patch('/api/collections/:owner/:slug', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const body = ((await c.req.json().catch(() => null)) ?? {}) as {
      name?: unknown
      slug?: unknown
      public?: unknown
    }
    const set: Partial<typeof schema.collections.$inferInsert> = {}
    if (typeof body.name === 'string' && body.name.trim()) set.name = body.name.trim().slice(0, 200)
    // A form that sends the visibility it already has (the settings page always
    // does) is not changing it: members may still rename.
    if (body.public !== undefined && (body.public === true) !== access.collection.public) {
      // Visibility is an admin decision (v1 rule): it changes who can read every version.
      const refused = keyCannotManage(c)
      if (refused) return refused
      if (!isAdmin(access.role))
        return jsonError(c, 403, 'Only org owners and admins can change visibility')
      set.public = body.public === true
    }
    if (body.slug !== undefined && body.slug !== access.collection.slug) {
      // The slug is an admin decision too.
      const refused = keyCannotManage(c)
      if (refused) return refused
      if (!isAdmin(access.role))
        return jsonError(c, 403, 'Only org owners and admins can change the slug')
      const err = validateCollectionSlug(body.slug)
      if (err) return jsonError(c, 422, err)
      const [taken] = await c.var.ports.db
        .select({ id: schema.collections.id })
        .from(schema.collections)
        .where(
          and(
            eq(schema.collections.organizationId, access.owner.id),
            eq(schema.collections.slug, body.slug as string),
          ),
        )
        .limit(1)
      if (taken) return jsonError(c, 409, 'Collection already exists')
      set.slug = body.slug as string
    }
    if (Object.keys(set).length > 0) {
      try {
        await c.var.ports.db
          .update(schema.collections)
          .set({ ...set, updatedAt: new Date() })
          .where(eq(schema.collections.id, access.collection.id))
      } catch (err) {
        if (isUniqueViolation(err)) return jsonError(c, 409, 'Collection already exists')
        throw err
      }
      // collection.json carries the name, slug and visibility (spec 11.1).
      await c.var.ports.jobs.enqueue({
        type: 'collection.info',
        collectionId: access.collection.id,
      })
    }
    return c.json({ ok: true, slug: set.slug ?? access.collection.slug })
  })

  app.delete('/api/collections/:owner/:slug', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const refused = keyCannotManage(c)
    if (refused) return refused
    if (!isAdmin(access.role)) return jsonError(c, 403, 'Forbidden')
    // Rows go (cascading to versions, sessions, placements, webhooks). Repository
    // objects stay until garbage collection exists (edge-redesign.md, Storage layout).
    // The tombstone keeps the counters the deletion zeroes, and tells reference-log
    // compaction to drop the collection's events.
    const { db } = c.var.ports
    const col = access.collection
    const [totals] = await db
      .select({ n: count(), bytes: sql<number>`coalesce(sum(${schema.versions.totalBytes}), 0)` })
      .from(schema.versions)
      .where(eq(schema.versions.collectionId, col.id))
    // A live ARK outlives its collection as a tombstone (the ARK policy's promise).
    const arkGrave = await arkTombstoneFor(db, col, access.owner)
    await db.batch([
      db
        .insert(schema.collectionTombstones)
        .values({
          collectionId: col.id,
          organizationId: col.organizationId,
          slug: col.slug,
          refEvents: col.refEvents,
          refBytes: col.refBytes,
          versions: totals?.n ?? 0,
          totalBytes: Number(totals?.bytes ?? 0),
          deletedBy: c.var.principal?.userId ?? null,
          recordLayout: col.recordLayout,
        })
        .onConflictDoUpdate({
          target: schema.collectionTombstones.collectionId,
          set: {
            slug: col.slug,
            refEvents: col.refEvents,
            refBytes: col.refBytes,
            deletedAt: new Date(),
            recordLayout: col.recordLayout,
            recordsDroppedAt: null,
          },
        }),
      db.delete(schema.collections).where(eq(schema.collections.id, col.id)),
      // Stars have no key to what they star: uses' links to it cascade, its stars don't.
      db
        .delete(schema.stars)
        .where(and(eq(schema.stars.kind, 'collection'), eq(schema.stars.targetId, col.id))),
      ...(arkGrave ? [db.insert(schema.arkTombstones).values(arkGrave).onConflictDoNothing()] : []),
    ])
    return c.json({ ok: true })
  })

  app.post('/api/collections/:owner/:slug/transfer', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const refused = keyCannotManage(c)
    if (refused) return refused
    if (!isAdmin(access.role)) return jsonError(c, 403, 'Forbidden')
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { targetOrgSlug?: unknown }
    if (typeof body.targetOrgSlug !== 'string')
      return jsonError(c, 400, '"targetOrgSlug" is required')
    const target = await membership(c, body.targetOrgSlug)
    if (!target.org) return jsonError(c, 404, 'Target org not found')
    if (!isAdmin(target.role))
      return jsonError(c, 403, 'You must be an owner or admin of the target org')
    const [taken] = await c.var.ports.db
      .select({ id: schema.collections.id })
      .from(schema.collections)
      .where(
        and(
          eq(schema.collections.organizationId, target.org.id),
          eq(schema.collections.slug, access.collection.slug),
        ),
      )
      .limit(1)
    if (taken) return jsonError(c, 409, 'The target org already has a collection with this slug')
    const { db } = c.var.ports
    const id = access.collection.id
    // The old owner's mirrors end, and webhooks are off until the new owner turns them on.
    await db.batch([
      db
        .update(schema.collections)
        .set({ organizationId: target.org.id, updatedAt: new Date() })
        .where(eq(schema.collections.id, id)),
      db
        .delete(schema.placements)
        .where(
          and(
            eq(schema.placements.collectionId, id),
            eq(schema.placements.role, 'mirror'),
            inArray(
              schema.placements.locationId,
              db
                .select({ id: schema.storageLocations.id })
                .from(schema.storageLocations)
                .where(ne(schema.storageLocations.organizationId, target.org.id)),
            ),
          ),
        ),
      db
        .update(schema.collectionWebhooks)
        .set({ enabled: false, updatedAt: new Date() })
        .where(eq(schema.collectionWebhooks.collectionId, id)),
    ])
    await c.var.ports.jobs.enqueue({ type: 'collection.info', collectionId: id })
    // The new owner's default mirrors apply from now on.
    await queueMirrors(c.var.ports, id)
    return c.json({ ok: true, newOwner: target.org.slug })
  })

  app.post('/api/collections/:owner/:slug/fork', async (c) => {
    const access = await requireCollection(c, 'read')
    if (access instanceof Response) return access
    if (!c.var.principal) return jsonError(c, 401, 'Authentication required')
    const body = await readJson(c, 64 * 1024)
    if (body instanceof Response) return body
    if (typeof body.targetOrg !== 'string') return jsonError(c, 400, '"targetOrg" is required')
    const target = await membership(c, body.targetOrg)
    if (!target.org) return jsonError(c, 404, 'Target org not found')
    if (!target.role) return jsonError(c, 403, 'Forbidden')
    const slug = typeof body.slug === 'string' ? body.slug : access.collection.slug
    const err = validateCollectionSlug(slug)
    if (err) return jsonError(c, 422, err)
    const head = access.collection.headVersionId
    if (!head) return jsonError(c, 422, 'Nothing to fork: the collection has no versions')
    const [version] = await c.var.ports.db
      .select()
      .from(schema.versions)
      .where(eq(schema.versions.id, head))
    const [taken] = await c.var.ports.db
      .select({ id: schema.collections.id })
      .from(schema.collections)
      .where(
        and(
          eq(schema.collections.organizationId, target.org.id),
          eq(schema.collections.slug, slug),
        ),
      )
      .limit(1)
    if (taken) return jsonError(c, 409, 'Collection already exists')
    const forked = await forkCollection(
      c.var.ports,
      { collection: access.collection, version: version! },
      { organizationId: target.org.id, slug, name: access.collection.name, public: false },
      access.isMember,
    )
    return c.json(
      {
        id: forked.collection.id,
        owner: target.org.slug,
        slug,
        name: forked.collection.name,
        forkedFrom: {
          owner: access.owner.slug,
          slug: access.collection.slug,
          version: version!.semver,
        },
        version: { semver: forked.version.semver, recordCount: forked.version.recordCount },
      },
      201,
    )
  })

  app.post('/api/collections/:owner/:slug/metadata', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    // Metadata goes into the version root, so it follows the input rules.
    const patch = await readJson(c, MAX_METADATA_BODY)
    if (patch instanceof Response) return patch
    const ports = c.var.ports
    const base = await headBase(ports, access.collection.id)
    if (!base) return jsonError(c, 422, 'No versions exist yet')
    if (access.collection.recordLayout === 'v3') {
      const store = ports.stores.v3
      const current = await metadataOf(store, await headView(store, access.collection.id))
      const merged: Record<string, unknown> = { ...(current ?? {}), ...patch }
      for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k]
      const r = await commitV3Metadata(
        ports,
        access.collection.id,
        Object.keys(merged).length ? merged : null,
        c.var.principal?.userId ?? null,
      )
      if (!r) return c.json({ semver: base.semver, unchanged: true })
      return c.json({ semver: r.version.semver, hash: r.version.hash, status: 'completed' }, 201)
    }
    const repo = await ports.stores.forCollection(access.collection.id)
    const root = await repo.root(base.hash)
    const priv = root.private ? await repo.privateSet(root.private) : null
    // A patch over the current metadata; null clears a field.
    const merged: Record<string, unknown> = { ...(root.metadata ?? {}), ...patch }
    for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k]
    const metadata = Object.keys(merged).length ? merged : null
    if (JSON.stringify(metadata) === JSON.stringify(root.metadata ?? null))
      return c.json({ semver: base.semver, unchanged: true })
    const hashes = new Map<string, string>()
    for (const [slug, t] of Object.entries(priv?.types ?? {})) hashes.set(slug, t.schema)
    for (const [slug, t] of Object.entries(root.public.types)) hashes.set(slug, t.schema)
    const types = await Promise.all(
      [...hashes].map(async ([slug, h]) => ({
        slug,
        schema: await repo.schema(h),
        schemaHash: h,
        public: null,
        private: null,
      })),
    )
    // No change streams, so a commit a deletion window interrupted simply runs again.
    const r = await fenced(ports.db, (fence) =>
      commitVersion(ports, {
        collectionId: access.collection.id,
        fence,
        base,
        types,
        metadata,
        message: 'Metadata update',
        pushedBy: c.var.principal?.userId ?? null,
      }),
    )
    if (r.status === 'conflict') return jsonError(c, 409, 'Version conflict')
    if (r.status !== 'committed') return c.json({ semver: base.semver, unchanged: true })
    return c.json({ semver: r.version.semver, hash: r.version.hash, status: 'completed' }, 201)
  })

  return app
}
