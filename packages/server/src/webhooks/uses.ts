/**
 * Webhooks on uses (planning: used-by.md, build step 2). A use has one webhook URL and
 * secret for all its collections; each use_collections row says which kinds of version
 * (major, minor, patch) it wants, all false by default.
 *
 *   version.published job → one use_deliveries row per use that asked for that kind of
 *   version of that collection, has a webhook, and whose manager can still read the
 *   collection → one uses.deliver job per row; retries as collection webhooks do
 *   (webhooks.ts: the same headers, signature, backoff, and attempts).
 *
 * No exceptions for a version the use's own tool pushed: Underlay doesn't know which use
 * wrote a version, and skipping its own updates is the tool's job.
 */
import type { BumpType } from '@underlay/protocol'
import { and, eq, isNotNull } from 'drizzle-orm'

import { chunks } from '../db/chunks.js'
import * as schema from '../db/schema.js'
import { registerJob } from '../jobs.js'
import type { Ports } from '../ports.js'
import { canReadCollection, rolesOf } from '../uses/uses.js'
import { MAX_ATTEMPTS, postSigned, retryDelay } from './webhooks.js'

/** The body every use delivery starts from: the collection webhook's, and the use. */
export function usePayload(
  use: { id: string; name: string },
  owner: string,
  collection: string,
  v: typeof schema.versions.$inferSelect | null,
  bump: BumpType | null,
  event = 'version.created',
) {
  return {
    event,
    use: { id: use.id, name: use.name },
    collection: { owner, slug: collection },
    version: v
      ? {
          semver: v.semver,
          hash: v.hash,
          major: v.major,
          minor: v.minor,
          patch: v.patch,
          recordCount: v.recordCount,
          assetCount: v.fileCount,
        }
      : null,
    bumpType: bump,
  }
}

/** After a version is published: a delivery row and a job per use that asked for it. */
export async function enqueueUseDeliveries(
  ports: Ports,
  versionId: string,
  bump: BumpType,
): Promise<number> {
  const { db } = ports
  const [row] = await db
    .select({ v: schema.versions, c: schema.collections, o: schema.organization })
    .from(schema.versions)
    .innerJoin(schema.collections, eq(schema.collections.id, schema.versions.collectionId))
    .innerJoin(schema.organization, eq(schema.organization.id, schema.collections.organizationId))
    .where(eq(schema.versions.id, versionId))
    .limit(1)
  if (!row) return 0
  const wanted = (
    await db
      .select({ u: schema.uses })
      .from(schema.useCollections)
      .innerJoin(schema.uses, eq(schema.uses.id, schema.useCollections.useId))
      .where(
        and(
          eq(schema.useCollections.collectionId, row.c.id),
          eq(schema.useCollections[bump], true),
          isNotNull(schema.uses.webhookUrl),
          eq(schema.uses.webhookEnabled, true),
        ),
      )
  ).map((r) => r.u)
  if (wanted.length === 0) return 0
  // Follows its manager's access: a private collection's webhooks stop when it ends.
  const managers = await rolesOf(
    db,
    wanted.map((u) => u.managedBy),
  )
  const allowed = wanted.filter((u) =>
    canReadCollection(managers.get(u.managedBy) ?? new Map(), row.c),
  )
  // Idempotent per (use, version): a retried job doesn't double-deliver.
  const existing = await db
    .select({ useId: schema.useDeliveries.useId })
    .from(schema.useDeliveries)
    .where(eq(schema.useDeliveries.versionId, versionId))
  const done = new Set(existing.map((e) => e.useId))
  const fresh = allowed.filter((u) => !done.has(u.id))
  if (fresh.length === 0) return 0
  const ids: { id: string }[] = []
  // About a dozen values a row; D1 binds at most 100 a statement.
  for (const part of chunks(fresh, 6)) {
    ids.push(
      ...(await db
        .insert(schema.useDeliveries)
        .values(
          part.map((u) => ({
            useId: u.id,
            collectionId: row.c.id,
            versionId,
            semver: row.v.semver,
            bumpType: bump,
            payload: usePayload(u, row.o.slug, row.c.slug, row.v, bump),
          })),
        )
        .returning({ id: schema.useDeliveries.id })),
    )
  }
  await ports.jobs.enqueueBatch(ids.map((r) => ({ type: 'uses.deliver', deliveryId: r.id })))
  return ids.length
}

export async function deliverToUse(ports: Ports, deliveryId: string): Promise<void> {
  const { db } = ports
  const [row] = await db
    .select({ d: schema.useDeliveries, u: schema.uses })
    .from(schema.useDeliveries)
    .innerJoin(schema.uses, eq(schema.uses.id, schema.useDeliveries.useId))
    .where(eq(schema.useDeliveries.id, deliveryId))
    .limit(1)
  if (!row || row.d.status === 'success') return
  const attempt = row.d.attempts + 1
  const record = async (
    ok: boolean,
    responseCode: number | null,
    error: string | null,
    durationMs: number,
    terminal = false,
  ) => {
    const exhausted = !ok && (terminal || attempt >= MAX_ATTEMPTS)
    const delay = retryDelay(attempt)
    await db
      .update(schema.useDeliveries)
      .set({
        status: ok ? 'success' : 'failed',
        attempts: attempt,
        responseCode,
        error: error?.slice(0, 2000) ?? null,
        durationMs,
        nextAttemptAt: ok || exhausted ? null : new Date(Date.now() + delay * 1000),
        deliveredAt: new Date(),
      })
      .where(eq(schema.useDeliveries.id, deliveryId))
    if (ok) {
      await db
        .update(schema.uses)
        .set({ lastDeliveryAt: new Date() })
        .where(eq(schema.uses.id, row.u.id))
    } else if (!exhausted) {
      await ports.jobs.enqueue({ type: 'uses.deliver', deliveryId }, { delaySeconds: delay })
    }
  }
  const { webhookUrl: url, webhookSecret: secret } = row.u
  if (!url || !secret) return record(false, null, 'Webhook removed', 0, true)
  if (!row.u.webhookEnabled) return record(false, null, 'Webhook disabled', 0, true)
  // Checked again when sent, not only when queued: retries, and a Retry pressed later,
  // stop once the manager can no longer read the collection.
  if (row.d.collectionId) {
    const [col] = await db
      .select()
      .from(schema.collections)
      .where(eq(schema.collections.id, row.d.collectionId))
      .limit(1)
    const roles = (await rolesOf(db, [row.u.managedBy])).get(row.u.managedBy)
    if (!col || !canReadCollection(roles ?? new Map(), col))
      return record(false, null, "The use's manager can no longer read this collection", 0, true)
  }
  const body = JSON.stringify({
    ...row.d.payload,
    delivery: { id: row.d.id, timestamp: new Date().toISOString() },
  })
  const r = await postSigned(ports, url, secret, row.d.event, row.d.id, body)
  await record(r.ok, r.status, r.error, r.durationMs)
}

registerJob('uses.deliver', async (job, ports) => deliverToUse(ports, String(job.deliveryId)))
