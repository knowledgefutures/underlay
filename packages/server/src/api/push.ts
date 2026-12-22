/**
 * Push routes, mounted at /api/collections.
 *
 * Delta push, the protocol's one way to publish (docs/protocol/v2.md, section 11.4):
 *   POST   /:owner/:slug/push                      open a session against a base
 *   POST   /:owner/:slug/push/:sid/records         NDJSON {id,type,data,private?}
 *   POST   /:owner/:slug/push/:sid/deletes         NDJSON {type,id}
 *   POST   /:owner/:slug/push/:sid/commit          ?async=true for a job
 *   GET    /:owner/:slug/push/:sid                 status (and result after an async commit)
 *   DELETE /:owner/:slug/push/:sid                 abandon
 */
import {
  checkPatternSafety,
  hashSchema,
  parseSemver,
  PatternChecks,
  schemaRelaxes,
} from '@underlay/protocol'
import { and, count, eq, isNotNull, isNull, sum } from 'drizzle-orm'
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { cleanupConfig } from '../cleanup/config.js'
import * as schema from '../db/schema.js'
import { SMALL_UPLOAD_BYTES } from '../files/files.js'
import { registerJob } from '../jobs.js'
import { withAssetNames } from '../lib/asset-names.js'
import type { Ports } from '../ports.js'
import {
  headBase,
  ingestDeletes,
  batchLimits,
  ingestRecords,
  MAX_BATCH_BYTES,
} from '../push/delta.js'
import { finalizeSession, type Outcome } from '../push/finalize.js'
import { settleSession } from '../push/outcome.js'
import { unitProgress } from '../push/recover.js'
import {
  createSession,
  getSession,
  limits,
  loadInputs,
  schemaSetError,
  SESSION_TTL_MS,
  type SessionInputs,
  type SessionRow,
  transition,
} from '../push/session.js'
import { v3SchemaError } from '../v3/rules.js'
import { v3BaseInputs, v3NeededFiles, v3Revalidates } from '../v3/session.js'
import { collectionFileSizes } from '../versions/file-refs.js'
import { type CollectionAccess, jsonError, requireCollection } from './access.js'
import { BodyTooLarge, readJson, readLines, readText } from './body.js'

const MAX_OPEN_BYTES = 8 * 1024 * 1024
/**
 * Commits run as a job even without ?async above this many uploaded records,
 * or base records whose type's schema changes (they're all revalidated).
 */
export const commitConfig = { asyncAbove: 100_000 }

/**
 * This node's push limits, advertised when a session opens (docs/protocol/v2.md,
 * section 11.4). Read on each call: tests lower some of them.
 */
export const pushLimits = (session: Pick<SessionRow, 'inKeyOrder'> = { inKeyOrder: false }) => ({
  open_bytes: MAX_OPEN_BYTES,
  batch_bytes: batchLimits(session).bytes,
  batch_lines: batchLimits(session).lines,
  session_idle_seconds: SESSION_TTL_MS / 1000,
  open_sessions: limits.openSessions,
  asset_bytes: SMALL_UPLOAD_BYTES,
})

registerJob('push.commit', async (job, ports) => {
  await finalizeSession(ports, String(job.sessionId))
})

async function readNdjson(c: Context<AppEnv>): Promise<string | Response> {
  try {
    return await readText(c, MAX_BATCH_BYTES)
  } catch (err) {
    if (err instanceof BodyTooLarge)
      return jsonError(c, 413, `Batches are limited to ${MAX_BATCH_BYTES} bytes`)
    throw err
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** The session named in the URL, if it belongs to this collection and caller. */
async function ownSession(
  c: Context<AppEnv>,
  access: CollectionAccess,
): Promise<SessionRow | Response> {
  const session = await getSession(c.var.ports, c.req.param('sid') ?? '')
  if (!session || session.collectionId !== access.collection.id) {
    return jsonError(c, 404, 'Session not found')
  }
  if (session.userId !== c.var.principal?.userId) return jsonError(c, 403, 'Not your session')
  return session
}

/** The schemas and metadata of a base version (for sessions that keep them). */
async function baseInputs(c: Context<AppEnv>, collectionId: string, baseHash: string | null) {
  if (!baseHash) return { schemas: {}, metadata: null }
  if ((await c.var.ports.stores.layoutOf(collectionId)) === 'v3')
    return v3BaseInputs(c.var.ports, collectionId)
  const repo = await c.var.ports.stores.forCollection(collectionId)
  const root = await repo.root(baseHash)
  const priv = root.private ? await repo.privateSet(root.private) : null
  const hashes = new Map<string, string>()
  for (const [slug, t] of Object.entries(priv?.types ?? {})) hashes.set(slug, t.schema)
  for (const [slug, t] of Object.entries(root.public.types)) hashes.set(slug, t.schema)
  const schemas: Record<string, Record<string, unknown>> = {}
  for (const [slug, h] of hashes) schemas[slug] = await repo.schema(h)
  return { schemas, metadata: root.metadata }
}

/**
 * Check a requested base semver against the head. Null, undefined and "latest"
 * (as the read routes take it) mean "no check": the session opens on the head.
 */
function baseConflict(requested: unknown, head: { semver: string } | null): boolean {
  if (requested === null || requested === undefined || requested === 'latest') return false
  if (typeof requested !== 'string') return true
  return parseSemver(requested).semver !== (head?.semver ?? null)
}

async function commitRoute(c: Context<AppEnv>, session: SessionRow) {
  const ports = c.var.ports
  const body = await readJson(c, 64 * 1024)
  if (body instanceof Response) return body
  const wantsAsync =
    ['true', '1'].includes(c.req.query('async') ?? '') ||
    body.async === true ||
    session.recordsReceived > commitConfig.asyncAbove ||
    (await revalidates(ports, session)) > commitConfig.asyncAbove
  if (body.rebase !== undefined && typeof body.rebase !== 'boolean')
    return jsonError(c, 400, '"rebase" must be a boolean')
  // `rebase`: commit on the head as it is now, not the base the session opened
  // on. The session's records and deletes apply on top of whatever landed since,
  // and its schemas and metadata replace the head's. For a writer that knows its
  // changes don't depend on the base (a bulk load of upserts).
  const head = body.rebase === true ? await headBase(ports, session.collectionId) : undefined
  const rebased =
    head === undefined ? {} : { baseVersionId: head?.id ?? null, baseSemver: head?.semver ?? null }
  // Each commit attempt traces its own steps (push/trace.ts).
  const freshTrace = { commitStep: null, commitStepAt: null, commitLastError: null }
  const started = retryable(session)
    ? // A commit that failed on the server's side goes again, from the session's
      // uploads (still in storage) and a fresh plan.
      await transition(ports, session.id, 'failed', 'committing', {
        finalizeStartedAt: new Date(),
        commitStarted: true,
        error: null,
        ...freshTrace,
        commitPlan: null,
        commitPhase: null,
        assemblyLease: null,
        stalls: 0,
        progressAt: new Date(),
        expiresAt: new Date(Date.now() + SESSION_TTL_MS),
        ...rebased,
      })
    : // The error of a commit refused for missing files is cleared on the next try.
      await transition(ports, session.id, 'open', 'committing', {
        finalizeStartedAt: new Date(),
        commitStarted: true,
        error: null,
        ...freshTrace,
        ...rebased,
      })
  if (!started) {
    const now = await getSession(ports, session.id)
    if (now?.status === 'committed') return c.json(withAssetNames(now.result ?? {}), 201)
    if (now?.status === 'failed')
      return jsonError(
        c,
        409,
        'Session failed, and not in a way committing again can fix; push again in a new session',
        { cause: withAssetNames(now.error ?? null) },
      )
    return jsonError(c, 409, `Session is ${now?.status ?? 'gone'}`)
  }
  if (wantsAsync) {
    await ports.jobs.enqueue({ type: 'push.commit', sessionId: session.id })
    return c.json(
      {
        session_id: session.id,
        status: 'committing',
        poll: `GET ${new URL(c.req.url).pathname.replace(/\/commit$/, '')}`,
      },
      202,
    )
  }
  let outcome: Outcome
  try {
    outcome = await finalizeSession(ports, session.id)
  } catch (err) {
    // A commit that threw (a storage or database blip) would otherwise stay
    // `committing` until the sweep fails it. Fail it now with a 500, which
    // retryable() lets the client commit again from the same session.
    console.error(`push commit ${session.id} failed`, err)
    const failed: Outcome = {
      status: 500,
      body: {
        error: 'The commit failed on the server. Commit this session again.',
        statusCode: 500,
      },
    }
    await settleSession(ports, session.id, failed).catch(() => false)
    const now = await getSession(ports, session.id)
    if (now?.status === 'committed') return c.json(withAssetNames(now.result ?? {}), 201)
    return c.json(failed.body, 500)
  }
  return c.json(outcome.body, outcome.status)
}

/**
 * Can a failed session be committed again? When the failure was the server's
 * (500: a commit step kept failing or stopped moving; 503: storage cleanup got
 * in the way), and its uploads are still in storage with time to spare before
 * cleanup deletes them. A refusal (422, 409: invalid records, a moved base) is
 * the same the next time.
 */
function retryable(s: SessionRow): boolean {
  const code = s.error?.statusCode
  return (
    s.status === 'failed' &&
    s.cleanedAt === null &&
    (code === 500 || code === 503) &&
    s.expiresAt.getTime() > Date.now() - cleanupConfig.sessionGraceMs + 60 * 60 * 1000
  )
}

/**
 * Records of the base the commit has to revalidate: those of every type whose
 * schema the session changes. A small push that changes a large type's schema
 * is O(type size), so it goes to the async path too.
 */
async function revalidates(ports: Ports, session: SessionRow): Promise<number> {
  if (!session.baseVersionId) return 0
  if ((await ports.stores.layoutOf(session.collectionId)) === 'v3')
    return v3Revalidates(ports, session)
  const [base] = await ports.db
    .select({ typeCounts: schema.versions.typeCounts })
    .from(schema.versions)
    .where(eq(schema.versions.id, session.baseVersionId))
  if (!base) return 0
  const open = await ports.db
    .select({ slug: schema.schemaUsage.typeSlug, hash: schema.schemaUsage.schemaHash })
    .from(schema.schemaUsage)
    .where(
      and(
        eq(schema.schemaUsage.collectionId, session.collectionId),
        isNull(schema.schemaUsage.toSeq),
      ),
    )
  const was = new Map(open.map((u) => [u.slug, u.hash]))
  const inputs = await loadInputs(ports, session.id)
  let n = 0
  for (const [slug, body] of Object.entries(inputs.schemas)) {
    const before = was.get(slug)
    if (!before || before === hashSchema(body)) continue
    // A change that can't reject a record isn't revalidated.
    const repo = await ports.stores.forCollection(session.collectionId)
    if (schemaRelaxes(await repo.schema(before), body)) continue
    n += base.typeCounts[slug] ?? 0
  }
  return n
}

/**
 * A session's status. While it takes uploads or commits, `progress` says where
 * it is: its runs (and compactions running), then the commit's phase
 * (compacting, planning, units, assembling, validating) and its units done.
 */
async function statusBody(ports: Ports, s: SessionRow) {
  const body = {
    session_id: s.id,
    status: s.status,
    records_received: s.recordsReceived,
    expires_at: s.expiresAt,
    created_at: s.createdAt,
    finalize_started_at: s.finalizeStartedAt,
    // Whether the uploads came in key order: an upload that overlapped an earlier
    // one's key range leaves records scattered across packs (layout F).
    in_key_order: s.inKeyOrder,
    overlapping_uploads: s.overlappingUploads,
    result: withAssetNames(s.result ?? null),
    error: withAssetNames(s.error ?? null),
    // Where the commit last was, and the last error a step threw (push/trace.ts): kept
    // after the session settles, so a failed or stalled commit says where it stopped.
    commit_step: s.commitStep,
    commit_step_started_at: s.commitStepAt,
    commit_last_error: s.commitLastError ?? null,
  }
  if (s.status !== 'open' && s.status !== 'committing') return body
  const r = schema.pushRuns
  const [runs] = await ports.db
    .select({ n: count(), bytes: sum(r.bytes) })
    .from(r)
    .where(eq(r.sessionId, s.id))
  const [compacting] = await ports.db
    .select({ n: count() })
    .from(r)
    .where(and(eq(r.sessionId, s.id), isNotNull(r.mergingInto)))
  const units = s.commitPlan ? await unitProgress(ports, s.commitPlan) : null
  const phase =
    s.status === 'open'
      ? null
      : (s.commitPhase ??
        (!units ? 'committing' : units.done < units.total ? 'units' : 'assembling'))
  return {
    ...body,
    progress: {
      runs: runs?.n ?? 0,
      run_bytes: Number(runs?.bytes ?? 0),
      runs_compacting: compacting?.n ?? 0,
      phase,
      step: s.commitStep,
      units,
      progress_at: s.progressAt,
      stalls: s.stalls,
    },
  }
}

async function abandon(c: Context<AppEnv>, session: SessionRow) {
  await transition(c.var.ports, session.id, 'open', 'expired')
  return c.json({ ok: true })
}

/**
 * Declared files the caller must upload: those not held for the collection, by
 * the same test the commit applies (collectionFileSizes), so a file listed here
 * is exactly one the commit would refuse without an upload.
 */
async function neededFiles(
  c: Context<AppEnv>,
  access: CollectionAccess,
  baseHash: string | null,
  files: string[],
): Promise<string[]> {
  const wanted = [...new Set(files)]
  if (wanted.length === 0) return []
  if (access.collection.recordLayout === 'v3')
    return v3NeededFiles(c.var.ports, access.collection.id, wanted)
  const repo = await c.var.ports.stores.forCollection(access.collection.id)
  const held = await collectionFileSizes(c.var.ports.db, repo, access.collection, baseHash, wanted)
  return wanted.filter((h) => !held.has(h))
}

export function pushRoutes() {
  const app = new Hono<AppEnv>()

  // --- Delta push ---------------------------------------------------------------

  app.post('/:owner/:slug/push', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const body = await readJson(c, MAX_OPEN_BYTES)
    if (body instanceof Response) return body
    const ports = c.var.ports
    const head = await headBase(ports, access.collection.id)
    if (baseConflict(body.base, head))
      return jsonError(c, 409, 'Version conflict', { currentVersion: head?.semver ?? null })

    if (body.metadata !== undefined && body.metadata !== null && !isPlainObject(body.metadata))
      return jsonError(c, 400, '"metadata" must be an object or null')
    if (body.metadata_patch !== undefined && !isPlainObject(body.metadata_patch))
      return jsonError(c, 400, '"metadata_patch" must be an object')
    const base = await baseInputs(c, access.collection.id, head?.hash ?? null)
    // The whole new type set, including schemas kept from the base: a commit
    // refuses any schema that isn't acceptable, so say so now.
    const schemas = body.schemas !== undefined ? body.schemas : base.schemas
    const schemaErr =
      schemaSetError(schemas) ??
      (access.collection.recordLayout === 'v3'
        ? v3SchemaError(access.collection.public, schemas as SessionInputs['schemas'])
        : null)
    if (schemaErr) return jsonError(c, 422, schemaErr)
    // Patterns that backtrack for minutes: refused in new and changed schemas only,
    // so a collection that already holds one can still push.
    if (body.schemas !== undefined) {
      const checks = new PatternChecks()
      for (const [slug, s] of Object.entries(schemas as Record<string, unknown>)) {
        const kept = base.schemas[slug]
        if (kept && hashSchema(kept) === hashSchema(s)) continue
        const slow = checkPatternSafety(slug, s, checks)
        if (slow) return jsonError(c, 422, slow)
      }
    }
    const patch = body.metadata_patch
    const metadata =
      body.metadata !== undefined
        ? (body.metadata as Record<string, unknown> | null)
        : patch
          ? { ...(base.metadata ?? {}), ...patch }
          : base.metadata
    // "files" was this field's first name: refused, so a client sending it doesn't lose them.
    if (body.files !== undefined) return jsonError(c, 400, 'Name the assets "assets", not "files"')
    const files = (body.assets ?? {}) as { add?: unknown; remove?: unknown }
    // Bare hex or a `ul:asset:` id, as everywhere else an asset hash is taken; anything else
    // is refused, not dropped, so a client never waits on assets it was never asked for.
    const hexList = (v: unknown, what: string): string[] | string => {
      if (v === undefined) return []
      if (!Array.isArray(v)) return `"assets.${what}" must be an array of asset ids`
      const out: string[] = []
      for (const h of v) {
        const m = typeof h === 'string' ? /^(?:ul:asset:)?([0-9a-f]{64})$/.exec(h) : null
        if (!m) return `"assets.${what}" holds ${JSON.stringify(h)}: write ul:asset:<hex>`
        out.push(m[1]!)
      }
      return out
    }
    const add = hexList(files.add, 'add')
    const remove = hexList(files.remove, 'remove')
    if (typeof add === 'string') return jsonError(c, 400, add)
    if (typeof remove === 'string') return jsonError(c, 400, remove)
    const inputs: SessionInputs = {
      schemas: schemas as SessionInputs['schemas'],
      metadata,
      files: { add, remove },
    }
    const session = await createSession(
      ports,
      {
        collectionId: access.collection.id,
        userId: c.var.principal!.userId,
        baseVersionId: head?.id ?? null,
        baseSemver: head?.semver ?? null,
        message: str(body.message),
        appId: str(body.app_id),
        actorId: str(body.actor_id),
        stripUnknownFields: body.strip_unknown_fields === true,
        // Only layout F packs records at upload: elsewhere it changes nothing.
        inKeyOrder: body.in_key_order === true && access.collection.recordLayout === 'f',
      },
      inputs,
    )
    return c.json({
      session_id: session.id,
      base: head?.semver ?? null,
      needed_assets: await neededFiles(
        c,
        access,
        head?.hash ?? null,
        inputs.files && 'add' in inputs.files ? inputs.files.add : [],
      ),
      expires_at: session.expiresAt,
      in_key_order: session.inKeyOrder,
      limits: pushLimits(session),
    })
  })

  app.post('/:owner/:slug/push/:sid/records', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const session = await ownSession(c, access)
    if (session instanceof Response) return session
    // Parsed line by line as the body arrives (v2-scale-review.md S6).
    const max = batchLimits(session).bytes
    let r
    try {
      r = await ingestRecords(c.var.ports, session, readLines(c, max))
    } catch (err) {
      if (err instanceof BodyTooLarge)
        return jsonError(c, 413, `Batches are limited to ${max} bytes`)
      throw err
    }
    return r.ok
      ? c.json({ received: r.received })
      : jsonError(c, r.status, r.error, { validationErrors: r.details, totalErrors: r.total })
  })

  app.post('/:owner/:slug/push/:sid/deletes', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const session = await ownSession(c, access)
    if (session instanceof Response) return session
    const text = await readNdjson(c)
    if (text instanceof Response) return text
    const r = await ingestDeletes(c.var.ports, session, text)
    return r.ok
      ? c.json({ received: r.received })
      : jsonError(c, r.status, r.error, { validationErrors: r.details, totalErrors: r.total })
  })

  app.post('/:owner/:slug/push/:sid/commit', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const session = await ownSession(c, access)
    if (session instanceof Response) return session
    return commitRoute(c, session)
  })

  app.get('/:owner/:slug/push/:sid', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const session = await ownSession(c, access)
    if (session instanceof Response) return session
    return c.json(await statusBody(c.var.ports, session))
  })

  app.delete('/:owner/:slug/push/:sid', async (c) => {
    const access = await requireCollection(c, 'write')
    if (access instanceof Response) return access
    const session = await ownSession(c, access)
    if (session instanceof Response) return session
    return abandon(c, session)
  })

  return app
}
