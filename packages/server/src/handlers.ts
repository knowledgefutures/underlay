/**
 * Job handlers. Imported by every entry so the registry is populated.
 *
 *   version.published   after a CAS publish: webhooks, mirror sync and the
 *                       reference log hang off this (phases 4, 7, 11)
 *   repo.repairLog      rewrite a collection's version log entries that a
 *                       commit failed to write after publishing
 *   push.compact        merge a full tier of a session's runs (push/compact.ts)
 *   commit.unit,        a parallel commit's key-range units and its assembly
 *   commit.assemble     (push/parallel.ts)
 *   mirror.version      copy the next version to a bucket mirror (locations/mirror.ts);
 *                       queued after each publish, and by the sweep for laggards
 *   maintenance.sweep   the cron's housekeeping (every 10 minutes), storage cleanup included
 *   cleanup.*           storage cleanup runs (cleanup/runs.ts)
 *   collection.info*    rewrite collection.json after a change outside a version
 *                       (versions/collection-info.ts)
 */
import {
  type BumpType,
  type FsckCursor,
  type FsckReport,
  fsckStep,
  KeyedLayout,
  readCollectionInfo,
  readHead,
} from '@underlay/protocol'
import { and, asc, eq, gt } from 'drizzle-orm'

import './files/files.js'
import { reconcileDue } from './billing/reconcile.js'
import { cleanupTick } from './cleanup/runs.js'
import './cleanup/layout-reclaim.js'
import * as schema from './db/schema.js'
import './push/compact.js'
import './push/parallel.js'
import './refs/log.js'
import './uses/social-image.js'
import { registerJob } from './jobs.js'
import { recheckLocations } from './locations/locations.js'
import { laggingPlacements, queueMirrors } from './locations/mirror.js'
import type { JobMessage, Ports } from './ports.js'
import { expireSessions } from './push/finalize.js'
import { recoverCommits } from './push/recover.js'
import { queueConversions } from './v3/convert.js'
import { v3FsckStep, type V3FsckCursor } from './v3/fsck.js'
import './v3/jobs.js'
import './v3/offsets.js'
import { expireUploads, recoverUploads } from './v3/uploads.js'
import { queueInfoBackfill } from './versions/collection-info.js'
import { appendVersionLog } from './versions/commit.js'
import { enqueueUseDeliveries } from './webhooks/uses.js'
import { enqueueDeliveries, purgeOldDeliveries } from './webhooks/webhooks.js'

registerJob('version.published', async (job, ports) => {
  await enqueueDeliveries(ports, String(job.versionId), job.bump as BumpType)
  await enqueueUseDeliveries(ports, String(job.versionId), job.bump as BumpType)
  const [v] = await ports.db
    .select({
      collectionId: schema.versions.collectionId,
      hash: schema.versions.hash,
      seq: schema.versions.seq,
    })
    .from(schema.versions)
    .where(eq(schema.versions.id, String(job.versionId)))
  // v3: the rebuild policy, the record pages' offset index, and mirrors
  // (locations/mirror-v3.ts). No reference index (decision 6) for v3 collections.
  if (v && (await ports.stores.layoutOf(v.collectionId)) === 'v3') {
    await ports.jobs.enqueue({ type: 'v3.rebuild', collectionId: v.collectionId })
    await ports.jobs.enqueue({ type: 'v3.offsets', collectionId: v.collectionId, seq: v.seq })
    await queueMirrors(ports, v.collectionId)
    return
  }
  await ports.jobs.enqueue({ type: 'refs.index', versionId: String(job.versionId) })
  if (v) await queueMirrors(ports, v.collectionId)
  // Layout F merges a collection's packs and index runs after a commit, a set a job. The
  // private set's only when the version has one: an idle job is a bulk slot and a dozen
  // storage calls, and a collection with no private records would pay them every commit.
  const repo = v && (await ports.stores.forCollection(v.collectionId))
  if (v && repo?.records) {
    const sets = (await repo.root(v.hash)).private
      ? (['public', 'private'] as const)
      : (['public'] as const)
    await ports.jobs.enqueueBatch(
      sets.map((set) => ({ type: 'layout.maintain', collectionId: v.collectionId, set })),
    )
  }
})

/** A job's record set, and the collection's layout F store for it (null: not on F). */
async function setLayout(ports: Ports, job: JobMessage): Promise<KeyedLayout | null> {
  const repo = await ports.stores.forCollection(String(job.collectionId))
  const records = repo.records?.[job.set === 'private' ? 'private' : 'public']
  return records instanceof KeyedLayout ? records : null
}

registerJob('layout.maintain', async (job, ports) => {
  const layout = await setLayout(ports, job)
  if (!layout) return
  // A merge too large for one job runs as key-range jobs, swapped in by the last.
  const more = await layout.maintain({
    split: (plan) =>
      ports.jobs.enqueueBatch(
        plan.ranges.map((_, i) => ({
          type: 'layout.merge',
          collectionId: String(job.collectionId),
          set: String(job.set ?? 'public'),
          plan: plan.id,
          range: i,
        })),
      ),
  })
  // Stopped by its time or storage-call budget: the next job carries on (a load's
  // last commit queues no other).
  if (more)
    await ports.jobs.enqueue({
      type: 'layout.maintain',
      collectionId: String(job.collectionId),
      set: String(job.set ?? 'public'),
    })
})

registerJob('layout.merge', async (job, ports) => {
  const layout = await setLayout(ports, job)
  if (!layout) return
  const plan = await layout.mergePlanById(String(job.plan))
  // Gone: swapped in, or abandoned.
  if (!plan) return
  if (await layout.mergeRange(plan, Number(job.range))) await layout.mergeSwap(plan)
})

registerJob('maintenance.sweep', async (_job, ports) => {
  await expireSessions(ports)
  // Commits and compactions that stopped moving: queued again, or failed with a reason.
  await recoverCommits(ports)
  await purgeOldDeliveries(ports)
  // Weekly counter reconciliation, a few collections at a time.
  await reconcileDue(ports)
  // Customer storage locations, re-checked daily.
  await recheckLocations(ports)
  // Yesterday's usage rollups, rebuilt once from the log (a retried batch counts once).
  await rebuildYesterday(ports)
  // Rewrite collection.json files earlier code wrote into the current form, once.
  await queueInfoBackfill(ports)
  // Mirrors that fell behind (a failed copy, a missed job) catch up.
  const lagging = await laggingPlacements(ports)
  await ports.jobs.enqueueBatch(
    lagging.map((placementId) => ({ type: 'mirror.version', placementId })),
  )
  // v3: stale uploads expired and stalled ones taken up, conversions queued, and one pass of
  // the deletion sweep over the v3 area. A failure in one is logged, and stops neither the
  // others nor the v2 housekeeping below.
  for (const [what, step] of [
    ['expire uploads', () => expireUploads(ports)],
    ['recover uploads', () => recoverUploads(ports)],
    ['queue conversions', () => queueConversions(ports)],
    ['queue the sweep', () => ports.jobs.enqueue({ type: 'v3.sweep' })],
  ] as const) {
    await step().catch((err) => console.error(`[v3] cron: ${what} failed:`, err))
  }
  // Storage cleanup: finished sessions and abandoned uploads, stalled runs, the weekly run.
  // Last, and on its own: a failure here shouldn't rerun the rest.
  await cleanupTick(ports).catch((err) => console.error('[cleanup] tick failed:', err))
})

/** Queue the rebuild of yesterday's usage rollups, once (a marker in the internal area). */
async function rebuildYesterday(ports: Ports) {
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const marker = `usage-rebuild/queued-${day}`
  if (await ports.stores.internal.head(marker)) return
  await ports.stores.internal.put(marker, day)
  await ports.jobs.enqueue({ type: 'usage.rebuild', day, step: 0 })
}

/**
 * fsck a collection's primary repository (protocol fsckStep): the log under this
 * deployment's key and the keys collection.json declares, then every version
 * against the one before, so each job checks a bounded number of changes. The
 * report goes to the internal area, fsck/<collectionId>.json, and grows as the
 * job chain runs (`running` until the last step).
 */
export const fsckConfig = { changesPerJob: 1_000_000 }

interface FsckState extends FsckReport {
  running: boolean
  step: number
  cursor: FsckCursor | V3FsckCursor | null
  fileBytes: boolean
  startedAt: string
  checkedAt: string | null
}

const fsckKey = (collectionId: string) => `fsck/${collectionId}.json`

async function saveFsck(ports: Ports, collectionId: string, state: FsckState) {
  await ports.stores.internal.put(fsckKey(collectionId), JSON.stringify(state), {
    contentType: 'application/json',
  })
}

registerJob('repo.fsck', async (job, ports) => {
  const collectionId = String(job.collectionId)
  await saveFsck(ports, collectionId, {
    ok: true,
    errors: [],
    moreErrors: 0,
    versions: 0,
    trees: 0,
    nodes: 0,
    leaves: 0,
    records: 0,
    files: 0,
    log: 'trusted keys',
    running: true,
    step: 0,
    cursor: null,
    fileBytes: job.fileBytes === true,
    startedAt: new Date().toISOString(),
    checkedAt: null,
  })
  await ports.jobs.enqueue({ type: 'repo.fsckStep', collectionId, step: 0 })
})

registerJob('repo.fsckStep', async (job, ports) => {
  const collectionId = String(job.collectionId)
  const obj = await ports.stores.internal.get(fsckKey(collectionId))
  const state = obj ? (JSON.parse(await obj.text()) as FsckState) : null
  if (!state?.running || state.step !== Number(job.step)) return // finished, or a duplicate
  const { report, cursor } = await fsckOne(ports, collectionId, state)
  const room = Math.max(0, 100 - state.errors.length)
  const next: FsckState = {
    ...state,
    ok: state.ok && report.ok,
    errors: [...state.errors, ...report.errors.slice(0, room)],
    moreErrors: state.moreErrors + report.moreErrors + Math.max(0, report.errors.length - room),
    versions: state.versions + report.versions,
    trees: state.trees + report.trees,
    nodes: state.nodes + report.nodes,
    leaves: state.leaves + report.leaves,
    records: state.records + report.records,
    files: state.files + report.files,
    step: state.step + 1,
    cursor,
    running: cursor !== null,
    checkedAt: cursor ? null : new Date().toISOString(),
  }
  await saveFsck(ports, collectionId, next)
  if (cursor) await ports.jobs.enqueue({ type: 'repo.fsckStep', collectionId, step: next.step })
  else if (!next.ok) console.error(`[fsck] ${collectionId}:`, next.errors.slice(0, 10))
})

/** One step of fsck, for the collection's layout. */
async function fsckOne(
  ports: Ports,
  collectionId: string,
  state: FsckState,
): Promise<{ report: FsckReport; cursor: FsckCursor | V3FsckCursor | null }> {
  if ((await ports.stores.layoutOf(collectionId)) === 'v3') {
    return v3FsckStep(ports, collectionId, {
      fileBytes: state.fileBytes,
      cursor: state.cursor as V3FsckCursor | null,
    })
  }
  const repo = await ports.stores.forCollection(collectionId)
  const own = (await ports.signer()).publicKey
  const info = await readCollectionInfo(repo, collectionId)
  return fsckStep(repo, {
    collectionId,
    trustedKeys: [own, ...(info?.keys ?? []).filter((k) => k.id !== own.id)],
    fileBytes: state.fileBytes,
    cursor: state.cursor as FsckCursor | null,
    changeBudget: fsckConfig.changesPerJob,
  })
}

registerJob('repo.repairLog', async (job, ports) => {
  const collectionId = String(job.collectionId)
  const repo = await ports.stores.forCollection(collectionId)
  const head = await readHead(repo, collectionId)
  const missing = await ports.db
    .select()
    .from(schema.versions)
    .where(
      and(eq(schema.versions.collectionId, collectionId), gt(schema.versions.seq, head?.seq ?? 0)),
    )
    .orderBy(asc(schema.versions.seq))
  for (const v of missing) await appendVersionLog(ports, repo, collectionId, v)
})
