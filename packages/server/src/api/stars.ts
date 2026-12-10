/**
 * Stars: a person's own list of collections and uses (Starred). Private to them: nobody
 * else sees who starred what, and there are no counts (used-by.md, decided 2026-12-10).
 *
 *   GET    /api/stars                              {collections, uses}, newest star first
 *   PUT    /api/collections/:owner/:slug/star
 *   DELETE /api/collections/:owner/:slug/star
 *   PUT    /api/uses/:id/star
 *   DELETE /api/uses/:id/star
 *
 * Starring takes something the caller can see. A star on something they can no longer see
 * (made private, deleted, or they left the org) stays but isn't listed.
 */
import { and, desc, eq, inArray } from 'drizzle-orm'
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { chunks } from '../db/chunks.js'
import * as schema from '../db/schema.js'
import type { Db } from '../ports.js'
import { canReadCollection, canSeeUse, useViews, viewerOf } from '../uses/uses.js'
import { jsonError, requireCollection } from './access.js'
import { requireUser } from './accounts.js'

type Kind = 'collection' | 'use'

/** Whether a person starred something. */
export async function isStarred(db: Db, userId: string | null, kind: Kind, targetId: string) {
  if (!userId) return false
  const [row] = await db
    .select({ id: schema.stars.targetId })
    .from(schema.stars)
    .where(
      and(
        eq(schema.stars.userId, userId),
        eq(schema.stars.kind, kind),
        eq(schema.stars.targetId, targetId),
      ),
    )
    .limit(1)
  return !!row
}

async function setStar(
  c: Context<AppEnv>,
  userId: string,
  kind: Kind,
  targetId: string,
  on: boolean,
) {
  const { db } = c.var.ports
  if (on) await db.insert(schema.stars).values({ userId, kind, targetId }).onConflictDoNothing()
  else
    await db
      .delete(schema.stars)
      .where(
        and(
          eq(schema.stars.userId, userId),
          eq(schema.stars.kind, kind),
          eq(schema.stars.targetId, targetId),
        ),
      )
  return c.json({ ok: true, starred: on })
}

export function starRoutes() {
  const app = new Hono<AppEnv>()

  app.get('/api/stars', async (c) => {
    const userId = requireUser(c, false)
    if (userId instanceof Response) return userId
    const { db } = c.var.ports
    const v = await viewerOf(db, c.var.principal)
    const rows = await db
      .select()
      .from(schema.stars)
      .where(eq(schema.stars.userId, userId))
      .orderBy(desc(schema.stars.createdAt))
    const order = (kind: Kind) => rows.filter((r) => r.kind === kind).map((r) => r.targetId)

    const collectionIds = order('collection')
    const found = new Map<
      string,
      {
        c: typeof schema.collections.$inferSelect
        o: typeof schema.organization.$inferSelect
        v: typeof schema.versions.$inferSelect | null
      }
    >()
    for (const part of chunks(collectionIds)) {
      for (const r of await db
        .select({ c: schema.collections, o: schema.organization, v: schema.versions })
        .from(schema.collections)
        .innerJoin(
          schema.organization,
          eq(schema.organization.id, schema.collections.organizationId),
        )
        .leftJoin(schema.versions, eq(schema.versions.id, schema.collections.headVersionId))
        .where(inArray(schema.collections.id, part)))
        found.set(r.c.id, r)
    }
    const collections = collectionIds
      .map((id) => found.get(id))
      .filter((r): r is NonNullable<typeof r> => !!r && canReadCollection(v.roles, r.c))
      .map(({ c: col, o, v: head }) => {
        const member = v.roles.has(o.id)
        return {
          owner: o.slug,
          ownerName: o.name,
          slug: col.slug,
          name: col.name,
          public: col.public,
          description: col.summary?.description ?? null,
          latestVersion: head?.semver ?? null,
          recordCount: head ? (member ? head.recordCount : head.publicRecordCount) : null,
          lastPushAt: head?.createdAt ?? null,
        }
      })

    const useIds = order('use')
    const useRows: (typeof schema.uses.$inferSelect)[] = []
    for (const part of chunks(useIds))
      useRows.push(...(await db.select().from(schema.uses).where(inArray(schema.uses.id, part))))
    const byId = new Map(useRows.map((u) => [u.id, u]))
    const uses = await useViews(
      db,
      v,
      useIds.map((id) => byId.get(id)).filter((u): u is NonNullable<typeof u> => !!u),
    )
    return c.json({ collections, uses })
  })

  for (const on of [true, false]) {
    const verb = on ? app.put.bind(app) : app.delete.bind(app)

    verb('/api/collections/:owner/:slug/star', async (c) => {
      const userId = requireUser(c, true)
      if (userId instanceof Response) return userId
      const access = await requireCollection(c, 'read')
      if (access instanceof Response) return access
      return setStar(c, userId, 'collection', access.collection.id, on)
    })

    verb('/api/uses/:id/star', async (c) => {
      const userId = requireUser(c, true)
      if (userId instanceof Response) return userId
      const v = await viewerOf(c.var.ports.db, c.var.principal)
      const [u] = await c.var.ports.db
        .select()
        .from(schema.uses)
        .where(eq(schema.uses.id, c.req.param('id') ?? ''))
        .limit(1)
      if (!u || !canSeeUse(v, u)) return jsonError(c, 404, 'Use not found')
      return setStar(c, userId, 'use', u.id, on)
    })
  }

  return app
}
