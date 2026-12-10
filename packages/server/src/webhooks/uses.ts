/**
 * Webhooks on uses (planning: used-by.md, build step 2). A use has one webhook URL and
 * secret for all its collections; each use_collections row says which kinds of version
 * (major, minor, patch) it wants, all false by default.
 *
 *   version.published job → a uses.versionPublished job (its own, so a collection with many
 *   uses can't hold up or fail the publish's other work) → one use_deliveries row per use
 *   that asked for that kind of version of that collection, has a webhook, and whose owner
 *   can read the collection, a page of uses a job → one uses.deliver job per row; retries as
 *   collection webhooks do (webhooks.ts: the same headers, signature, backoff, and attempts).
 *
 * The payload's counts are those the use's owner sees: the whole version's for a member of
 * the collection's org, the public ones for anyone else. Delivery is at least once.
 *
 * No exceptions for a version the use's own tool pushed: Underlay doesn't know which use
 * wrote a version, and skipping its own updates is the tool's job.
 */
import type { BumpType } from '@underlay/protocol'
import { and, asc, eq, gt, inArray, isNotNull } from 'drizzle-orm'

import { chunks } from '../db/chunks.js'
import * as schema from '../db/schema.js'
import { registerJob } from '../jobs.js'
import type { Ports } from '../ports.js'
import { ownerAccess } from '../uses/uses.js'
import { MAX_ATTEMPTS, postSigned, retryDelay } from './webhooks.js'

type Version = typeof schema.versions.$inferSelect

/** Uses fanned out to in one job: a bounded number of queries per invocation. */
const USES_PER_JOB = 300

/** The body every use delivery starts from: the collection webhook's, and the use. */
export function usePayload(
  use: { id: string; name: string },
  owner: string,
  collection: string,
  v: Version | null,
  bump: BumpType | null,
  /** The use's owner is a member of the collection's org: the whole version's counts. */
  member = false,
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
          recordCount: member ? v.recordCount : v.publicRecordCount,
          assetCount: member ? v.fileCount : v.publicFileCount,
        }
      : null,
    bumpType: bump,
  }
}

/** After a version is published: hand the uses' deliveries to their own job. */
export async function queueUseDeliveries(ports: Ports, versionId: string, bump: BumpType) {
  await ports.jobs.enqueue({ type: 'uses.versionPublished', versionId, bump })
}

/**
 * One page of a version's use deliveries: a row and a job per use (ids after `after`) that
 * asked for it, and the next page's job when there may be more. Returns how many it queued.
 */
export async function enqueueUseDeliveries(
  ports: Ports,
  versionId: string,
  bump: BumpType,
  after = '',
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
  const page = (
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
          gt(schema.uses.id, after),
        ),
      )
      .orderBy(asc(schema.uses.id))
      .limit(USES_PER_JOB)
  ).map((r) => r.u)
  if (page.length === USES_PER_JOB)
    await ports.jobs.enqueue({
      type: 'uses.versionPublished',
      versionId,
      bump,
      after: page[page.length - 1]!.id,
    })
  if (page.length === 0) return 0
  // An org's use acts as the org, a person's as its maker: only what the owner can read.
  const owners = await ownerAccess(db, page)
  const allowed = page.filter((u) => owners.reads(u, row.c))
  // Idempotent per (use, version): a rerun of this page doesn't add rows again, and sends
  // those a failed run added but didn't queue.
  const existing = new Map<string, { id: string; queued: boolean }>()
  for (const part of chunks(allowed.map((u) => u.id)))
    for (const e of await db
      .select({
        id: schema.useDeliveries.id,
        useId: schema.useDeliveries.useId,
        attempts: schema.useDeliveries.attempts,
        status: schema.useDeliveries.status,
      })
      .from(schema.useDeliveries)
      .where(
        and(
          eq(schema.useDeliveries.versionId, versionId),
          inArray(schema.useDeliveries.useId, part),
        ),
      ))
      existing.set(e.useId, { id: e.id, queued: e.attempts > 0 || e.status !== 'pending' })
  const resend = [...existing.values()].filter((e) => !e.queued).map((e) => e.id)
  const fresh = allowed.filter((u) => !existing.has(u.id))
  let queued = 0
  const send = async (ids: string[]) => {
    if (!ids.length) return
    await ports.jobs.enqueueBatch(
      ids.map((id) => ({ type: 'uses.deliver', deliveryId: id, attempt: 0 })),
    )
    queued += ids.length
  }
  await send(resend)
  // About a dozen values a row; D1 binds at most 100 a statement. Each chunk is queued as
  // soon as it's written, so a failure part way leaves nothing written and unqueued for long.
  for (const part of chunks(fresh, 6)) {
    const ids = await db
      .insert(schema.useDeliveries)
      .values(
        part.map((u) => ({
          useId: u.id,
          collectionId: row.c.id,
          versionId,
          semver: row.v.semver,
          bumpType: bump,
          payload: usePayload(u, row.o.slug, row.c.slug, row.v, bump, owners.member(u, row.c)),
        })),
      )
      .returning({ id: schema.useDeliveries.id })
    await send(ids.map((r) => r.id))
  }
  return queued
}

/**
 * Send one delivery. `attempt` is the attempt count the job was queued for: a job left over
 * from before a Retry (which starts again from 0) is stale and does nothing.
 */
export async function deliverToUse(
  ports: Ports,
  deliveryId: string,
  attempt?: number,
): Promise<void> {
  const { db } = ports
  const [row] = await db
    .select({ d: schema.useDeliveries, u: schema.uses })
    .from(schema.useDeliveries)
    .innerJoin(schema.uses, eq(schema.uses.id, schema.useDeliveries.useId))
    .where(eq(schema.useDeliveries.id, deliveryId))
    .limit(1)
  if (!row || row.d.status === 'success') return
  if (attempt !== undefined && attempt !== row.d.attempts) return
  const next = row.d.attempts + 1
  const record = async (
    ok: boolean,
    responseCode: number | null,
    error: string | null,
    durationMs: number,
    terminal = false,
  ) => {
    const exhausted = !ok && (terminal || next >= MAX_ATTEMPTS)
    const delay = retryDelay(next)
    await db
      .update(schema.useDeliveries)
      .set({
        status: ok ? 'success' : 'failed',
        attempts: next,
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
      await ports.jobs.enqueue(
        { type: 'uses.deliver', deliveryId, attempt: next },
        { delaySeconds: delay },
      )
    }
  }
  const { webhookUrl: url, webhookSecret: secret } = row.u
  if (!url || !secret) return record(false, null, 'Webhook removed', 0, true)
  if (!row.u.webhookEnabled) return record(false, null, 'Webhook disabled', 0, true)
  // Checked again when sent, not only when queued: retries, and a Retry pressed later,
  // stop once the owner can no longer read the collection.
  if (row.d.collectionId) {
    const [col] = await db
      .select()
      .from(schema.collections)
      .where(eq(schema.collections.id, row.d.collectionId))
      .limit(1)
    if (!col || !(await ownerAccess(db, [row.u])).reads(row.u, col))
      return record(false, null, "The use's owner can no longer read this collection", 0, true)
  }
  const body = JSON.stringify({
    ...row.d.payload,
    delivery: { id: row.d.id, timestamp: new Date().toISOString() },
  })
  const r = await postSigned(ports, url, secret, row.d.event, row.d.id, body)
  await record(r.ok, r.status, r.error, r.durationMs)
}

registerJob('uses.versionPublished', async (job, ports) =>
  enqueueUseDeliveries(
    ports,
    String(job.versionId),
    job.bump as BumpType,
    typeof job.after === 'string' ? job.after : '',
  ).then(() => undefined),
)
registerJob('uses.deliver', async (job, ports) =>
  deliverToUse(
    ports,
    String(job.deliveryId),
    typeof job.attempt === 'number' ? job.attempt : undefined,
  ),
)
