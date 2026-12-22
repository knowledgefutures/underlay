/** POST /api/kf/webhooks: KF Auth's events about a person (kf-console's conventions/webhooks.md). */
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { jsonColumn } from '../auth/auth.js'
import * as schema from '../db/schema.js'
import { refreshAddress } from '../lib/addresses.js'
import type { Db } from '../ports.js'
import { jsonError } from './access.js'
import { BodyTooLarge, readBytes } from './body.js'

export const KF_WEBHOOK_PATH = '/api/kf/webhooks'

const MAX_BODY = 64 * 1024
/** `metadata.disabledBy` of a key a ban disabled: ending the ban enables only those. */
const BY_BAN = 'kf-ban'

const endSessions = (db: Db, userId: string) =>
  db.delete(schema.session).where(eq(schema.session.userId, userId))

/** Disable a person's working keys, or enable those a ban disabled. */
async function setKeys(db: Db, userId: string, enabled: boolean) {
  const keys = await db
    .select({
      id: schema.apikey.id,
      enabled: schema.apikey.enabled,
      metadata: schema.apikey.metadata,
    })
    .from(schema.apikey)
    .where(eq(schema.apikey.referenceId, userId))
  for (const k of keys) {
    const { disabledBy, ...rest } = jsonColumn<Record<string, unknown>>(k.metadata) ?? {}
    if (enabled ? k.enabled !== false || disabledBy !== BY_BAN : k.enabled === false) continue
    await db
      .update(schema.apikey)
      .set({
        enabled,
        metadata: JSON.stringify(enabled ? rest : { ...rest, disabledBy: BY_BAN }),
        updatedAt: new Date(),
      })
      .where(eq(schema.apikey.id, k.id))
  }
}

export function kfWebhookRoutes() {
  const app = new Hono<AppEnv>()

  app.post(KF_WEBHOOK_PATH, async (c) => {
    const token = c.req.header('kf-console-token')
    if (!token) return jsonError(c, 401, 'Unauthorized')
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = await readBytes(c, MAX_BODY)
    } catch (err) {
      if (err instanceof BodyTooLarge) return jsonError(c, 413, 'Body too large')
      throw err
    }
    const kf = c.var.kf
    const registered = new URL(KF_WEBHOOK_PATH, c.var.config.appUrl).href
    if (!(await kf?.isConsoleCall(token, 'POST', registered, bytes)))
      return jsonError(c, 401, 'Unauthorized')
    let body: { event?: unknown; data?: { userId?: unknown } } | null
    try {
      body = JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      return jsonError(c, 400, 'Body must be JSON')
    }
    const kfId = body?.data?.userId
    if (typeof body?.event !== 'string' || typeof kfId !== 'string')
      return jsonError(c, 400, '"event" and "data.userId" are required')
    const { db } = c.var.ports
    const people = await db
      .select({ id: schema.account.userId })
      .from(schema.account)
      .where(and(eq(schema.account.providerId, 'kf-auth'), eq(schema.account.accountId, kfId)))
    for (const { id } of people) {
      switch (body.event) {
        case 'user.banned':
          await endSessions(db, id)
          await setKeys(db, id, false)
          break
        case 'user.unbanned':
          await setKeys(db, id, true)
          break
        case 'user.sessions-revoked':
          await endSessions(db, id)
          break
        case 'user.updated':
          await refreshAddress(db, kf, id)
          break
      }
    }
    return c.json({ ok: true })
  })

  return app
}
