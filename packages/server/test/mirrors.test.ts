import { createHash } from 'node:crypto'

import {
  headConfig,
  iterate,
  openRepo,
  PrefixedStore,
  readCollectionInfo,
  readHead,
  recordTree,
  type Repo,
  RepoSource,
  s3Store,
  v3,
  verifyLog,
  verifyTree,
} from '@underlay/protocol'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import { type FakeS3, startFakeS3 } from '../../protocol/test/stores/fake-s3.js'
import * as schema from '../src/db/schema.js'
import { PRIVATE_COLLECTION_ERROR } from '../src/locations/mirror-v3.js'
import { mirrorConfig, OTHER_OWNER_ERROR, queueMirrors } from '../src/locations/mirror.js'
import { cleanup, type Harness, harness, outboundCalls } from './harness.js'
import { attach, describeNotOnV3, onV3 } from './layouts.js'

const fakes: FakeS3[] = []
afterAll(async () => {
  for (const f of fakes.splice(0)) await f.close()
  await cleanup()
})
const defaults = { ...mirrorConfig }
afterEach(() => Object.assign(mirrorConfig, defaults))

async function fake(opts: { publicRead?: boolean; region?: string } = {}) {
  const f = await startFakeS3('bucket', 0, opts)
  fakes.push(f)
  return f
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const Book = {
  type: 'object',
  properties: { title: { type: 'string' }, cover: { type: 'object' } },
  required: ['title'],
}
const book = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'Book',
  data: { title },
  ...extra,
})

async function push(
  h: Harness,
  user: string,
  path: string,
  open: object,
  records: unknown[],
  deletes: unknown[] = [],
) {
  const res = await h.request(`${path}/push`, { method: 'POST', user, json: open })
  const sid = ((await res.json()) as { session_id: string }).session_id
  if (records.length)
    await h.request(`${path}/push/${sid}/records`, { method: 'POST', user, ndjson: records })
  if (deletes.length)
    await h.request(`${path}/push/${sid}/deletes`, { method: 'POST', user, ndjson: deletes })
  const commit = await h.request(`${path}/push/${sid}/commit`, { method: 'POST', user })
  expect(commit.status).toBe(201)
  return (await commit.json()) as { semver: string; hash: string }
}

async function addLocation(
  h: Harness,
  user: string,
  f: FakeS3,
  prefix: string,
  extra: object = {},
) {
  const res = await h.request('/api/orgs/org/locations', {
    method: 'POST',
    user,
    json: {
      name: prefix,
      endpoint: f.url,
      bucket: 'bucket',
      prefix,
      accessKeyId: 'AKID',
      secretAccessKey: 'secret',
      ...extra,
    },
  })
  return {
    status: res.status,
    body: (await res.json()) as {
      location: { id: string; status: string }
      check: { ok: boolean; publicRead: boolean; readBack: boolean }
    },
  }
}

/** The mirror as a reader sees it: a repository in the bucket, verified. */
/** A mirror's bucket as a third party opens it: in the collection's record layout, when given. */
function mirrorRepo(
  f: FakeS3,
  prefix: string,
  c?: { id: string; recordLayout: 'today' | 'f' | 'v3' },
): Repo {
  const store = s3Store({
    endpoint: f.url,
    bucket: 'bucket',
    accessKeyId: 'AKID',
    secretAccessKey: 'secret',
  })
  return openRepo(
    new PrefixedStore(store, prefix),
    c?.recordLayout === 'f' ? { layout: 'f', recordScope: c.id, nodes: 'delta' } : {},
  )
}

async function placements(h: Harness, user: string, path: string) {
  const res = await h.request(`${path}/placements`, { user })
  return (await res.json()) as {
    headSeq: number
    placements: {
      id: string
      role: string
      sets: string
      state: string
      syncedSeq: number
      lag: number
      lastError: string | null
      inherited: boolean
    }[]
  }
}

async function setup(storage: Parameters<typeof harness>[0] = {}) {
  const h = await harness(storage)
  const user = await h.member()
  const c = await h.collection('books')
  const path = '/api/collections/org/books'
  const cover = 'cover bytes'
  expect(
    (await h.request(`${path}/assets/${sha(cover)}`, { method: 'PUT', user, body: cover })).status,
  ).toBe(201)
  const v1 = await push(h, user, path, { schemas: { Book } }, [
    ...Array.from({ length: 2500 }, (_, i) => book(`b${i}`, `T${i}`)),
    book('cover', 'with a cover', {
      data: { title: 'c', cover: attach(sha(cover)) },
    }),
    book('secret', 'hidden', { private: true }),
  ])
  const v2 = await push(
    h,
    user,
    path,
    {},
    [book('b1', 'changed'), book('new', 'new')],
    [{ type: 'Book', id: 'b2' }],
  )
  return { h, user, c, path, cover, v1, v2 }
}

describe('bucket mirrors of layout F (records in packs of the collection)', () => {
  // F moves a manifest's head at most once a second; the tests' jobs needn't wait.
  beforeEach(() => void (headConfig.intervalMs = 25))
  afterEach(() => void (headConfig.intervalMs = 1000))

  it('copies the record files as written, and the bucket reads with no database', async () => {
    const { h, user, c, path, v2 } = await setup({ newCollections: 'f' })
    const f = await fake()
    const loc = await addLocation(h, user, f, 'mirror')
    const created = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public+private' },
    })
    expect(created.status).toBe(201)
    await h.drain()
    const mirror = (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!
    expect(mirror).toMatchObject({ syncedSeq: 2, state: 'active', lastError: null })

    // Opened as layout F over the bucket alone: every record reads, every tree verifies.
    const store = s3Store({
      endpoint: f.url,
      bucket: 'bucket',
      accessKeyId: 'AKID',
      secretAccessKey: 'secret',
    })
    const repo = openRepo(new PrefixedStore(store, 'mirror'), {
      layout: 'f',
      recordScope: c.id,
      nodes: 'delta',
    })
    expect(await readHead(repo, c.id)).toMatchObject({ seq: 2, versionHash: v2.hash })
    const root = await repo.root(v2.hash)
    const priv = await repo.privateSet(root.private!)
    for (const [set, t] of [
      ['public', root.public.types.Book!],
      ['private', priv.types.Book!],
    ] as const) {
      const src = new RepoSource(recordTree, repo, { set, type: 'Book' })
      expect((await verifyTree(src, t.root)).errors).toEqual([])
      let n = 0
      for await (const e of iterate(src, t.root, { payloads: true })) if (e.body) n++
      expect(n).toBe(t.count)
    }
    // No leaf bodies: the records are the collection's packs, a set's apart, copied as they are.
    const put = (part: string) => f.requests.some((r) => r.method === 'PUT' && r.url.includes(part))
    expect(put('/bodies/')).toBe(false)
    expect(put(`/runs/${c.id}/public/packs/`)).toBe(true)
    expect(put(`/runs/${c.id}/private/packs/`)).toBe(true)

    // The next version copies only what changed.
    const before = f.requests.length
    await push(h, user, path, {}, [book('b5', 'again')])
    await h.drain()
    expect(
      (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!.syncedSeq,
    ).toBe(3)
    expect(f.requests.slice(before).filter((r) => r.method === 'PUT').length).toBeLessThan(30)
  })

  it('copies the public set alone to a public-only mirror of a collection with private records', async () => {
    // Someone who doesn't own a collection may mirror it: they get its public records only.
    const { h, user, c, path, v2 } = await setup({ newCollections: 'f' })
    const f = await fake()
    const loc = await addLocation(h, user, f, 'mirror')
    await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    await h.drain()
    const mirror = (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!
    expect(mirror).toMatchObject({ syncedSeq: 2, state: 'active', lastError: null })
    const put = (part: string) => f.requests.some((r) => r.method === 'PUT' && r.url.includes(part))
    expect(put(`/runs/${c.id}/public/packs/`)).toBe(true)
    expect(put(`/runs/${c.id}/private/`)).toBe(false)
    // The public set reads from the bucket alone.
    const store = s3Store({
      endpoint: f.url,
      bucket: 'bucket',
      accessKeyId: 'AKID',
      secretAccessKey: 'secret',
    })
    const repo = openRepo(new PrefixedStore(store, 'mirror'), {
      layout: 'f',
      recordScope: c.id,
      nodes: 'delta',
    })
    const t = (await repo.root(v2.hash)).public.types.Book!
    const src = new RepoSource(recordTree, repo, { set: 'public', type: 'Book' })
    expect((await verifyTree(src, t.root)).errors).toEqual([])
    let n = 0
    for await (const e of iterate(src, t.root, { payloads: true })) if (e.body) n++
    expect(n).toBe(t.count)
  })

  it.each(['fork', 'parent'])(
    'keeps the files a fork and its parent share, mirrored to one location, when the %s merges them away',
    async (merger) => {
      // A fork reads its parent's files at the parent's keys, and a mirror copies them
      // there: one placement deleting what its collection no longer lists took files
      // the other's still does.
      const { h, user, path } = await setup({ newCollections: 'f' })
      const f = await fake()
      const loc = await addLocation(h, user, f, 'mirror')
      const mirror = async (p: string) =>
        expect(
          (
            await h.request(`${p}/placements`, {
              method: 'POST',
              user,
              json: { locationId: loc.body.location.id, sets: 'public+private' },
            })
          ).status,
        ).toBe(201)
      await mirror(path)
      await h.drain()
      const forkPath = '/api/collections/org/books-fork'
      const forked = await h.request(`${path}/fork`, {
        method: 'POST',
        user,
        json: { targetOrg: 'org', slug: 'books-fork' },
      })
      expect(forked.status).toBe(201)
      await mirror(forkPath)
      await h.drain()
      // Small commits, until one side's pack merge takes packs both list.
      for (let i = 0; i < 8; i++) {
        await push(h, user, merger === 'fork' ? forkPath : path, {}, [book(`n${i}`, 'n')])
        await h.drain()
      }
      // Each mirror reads from the bucket alone.
      for (const slug of ['books', 'books-fork']) {
        const [col] = await h.ports.db
          .select()
          .from(schema.collections)
          .where(eq(schema.collections.slug, slug))
        const [head] = await h.ports.db
          .select()
          .from(schema.versions)
          .where(eq(schema.versions.id, col!.headVersionId!))
        const repo = mirrorRepo(f, 'mirror', col!)
        expect(await readHead(repo, col!.id)).toMatchObject({ versionHash: head!.hash })
        const t = (await repo.root(head!.hash)).public.types.Book!
        let n = 0
        const src = new RepoSource(recordTree, repo, { set: 'public', type: 'Book' })
        for await (const e of iterate(src, t.root, { payloads: true })) if (e.body) n++
        expect(n).toBe(t.count)
      }
    },
  )
})

describeNotOnV3('not on v3 yet: mirrors (decision 8)')('bucket mirrors', () => {
  it('adds a location, mirrors the history, and the bucket reads as a repository', async () => {
    const { h, user, c, path, cover, v2 } = await setup()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'mirror')
    expect(loc.status).toBe(201)
    expect(loc.body.check).toMatchObject({ ok: true, publicRead: false, readBack: true })
    const list = await (await h.request('/api/orgs/org/locations', { user })).json()
    expect(JSON.stringify(list)).not.toContain('secret')

    const created = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public+private' },
    })
    expect(created.status).toBe(201)
    await h.drain()
    const status = await placements(h, user, path)
    const mirror = status.placements.find((p) => p.role === 'mirror')!
    expect(mirror).toMatchObject({
      syncedSeq: 2,
      lag: 0,
      state: 'active',
      lastError: null,
      inherited: false,
    })

    // A third party with read access sees a complete, verifiable repository.
    const repo = mirrorRepo(f, 'mirror', c)
    const head = await readHead(repo, c.id)
    expect(head).toMatchObject({ seq: 2, versionHash: v2.hash })
    const info = await readCollectionInfo(repo, c.id)
    const { entries } = await verifyLog(repo, c.id, info!.keys)
    expect(entries).toHaveLength(2)
    const root = await repo.root(v2.hash)
    const priv = await repo.privateSet(root.private!)
    for (const [set, t] of [
      ['public', root.public.types.Book!],
      ['private', priv.types.Book!],
    ] as const) {
      const src = new RepoSource(recordTree, repo, { set, type: 'Book' })
      expect((await verifyTree(src, t.root)).errors).toEqual([])
      let n = 0
      for await (const e of iterate(src, t.root, { payloads: true })) if (e.body) n++
      expect(n).toBe(t.count)
    }
    expect(root.public.types.Book!.count).toBe(2501)
    expect(priv.types.Book!.count).toBe(1)
    const file = await repo.blobs.get(`files/${sha(cover)}`)
    expect(sha(await file!.text())).toBe(sha(cover))

    // The next version copies only what changed.
    const before = f.requests.length
    await push(h, user, path, {}, [book('b5', 'again')])
    await h.drain()
    expect(
      (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!.syncedSeq,
    ).toBe(3)
    const puts = f.requests.slice(before).filter((r) => r.method === 'PUT').length
    expect(puts).toBeLessThan(20)
  })

  it('copies in budgeted steps, and a public mirror holds no private object', async () => {
    const { h, user, c, path, v2 } = await setup()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'pub')
    mirrorConfig.objectsPerJob = 3
    await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    await h.drain()
    const repo = mirrorRepo(f, 'pub')
    expect((await readHead(repo, c.id))?.versionHash).toBe(v2.hash)
    const root = await repo.root(v2.hash)
    const src = new RepoSource(recordTree, repo)
    expect((await verifyTree(src, root.public.types.Book!.root)).errors).toEqual([])
    const keys = [...f.objects.keys()].filter((k) => k.startsWith('pub/'))
    // Resumed copies don't redo work: about one write per object.
    const puts = f.requests.filter((r) => r.method === 'PUT' && r.url.includes('/pub/')).length
    expect(puts).toBeLessThanOrEqual(keys.length + 5)
    expect(keys.some((k) => k.startsWith('pub/private/'))).toBe(false)
    // The private tree's nodes aren't there either.
    const server = await h.ports.stores.forCollection(c.id)
    const sroot = await server.root(v2.hash)
    const privRoot = (await server.privateSet(sroot.private!)).types.Book!.root!
    expect(
      f.objects.has(`bucket/pub/nodes/${privRoot}`) || keys.includes(`pub/nodes/${privRoot}`),
    ).toBe(false)
  })

  it('refuses private sets on a bucket anyone can read, and broken locations', async () => {
    const { h, user, path } = await setup()
    const open = await fake({ publicRead: true })
    const loc = await addLocation(h, user, open, 'open')
    expect(loc.body.check.publicRead).toBe(true)
    const priv = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public+private' },
    })
    expect(priv.status).toBe(422)
    const pub = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    expect(pub.status).toBe(201)

    // A location whose first check fails isn't kept, and the answer says why.
    const f = await fake()
    const broken = await addLocation(h, user, f, 'x', { bucket: 'no-such-bucket' })
    expect(broken.status).toBe(422)
    expect(broken.body.check.ok).toBe(false)
    expect((broken.body as unknown as { error: string }).error).toMatch(
      /^No bucket named "no-such-bucket" at /,
    )
    const rows = await h.ports.db
      .select()
      .from(schema.storageLocations)
      .where(eq(schema.storageLocations.bucket, 'no-such-bucket'))
    expect(rows).toEqual([])
  })

  it('takes the region from the endpoint, and from the bucket when that is wrong', async () => {
    const { h, user } = await setup()
    const f = await fake({ region: 'eu-west-2' })
    // The fake's endpoint names no region: us-east-1 first, then the bucket's answer.
    const loc = await addLocation(h, user, f, 'r')
    expect(loc.body.check.ok).toBe(true)
    const [row] = await h.ports.db
      .select()
      .from(schema.storageLocations)
      .where(eq(schema.storageLocations.id, loc.body.location.id))
    expect(row!.region).toBe('eu-west-2')
    // A region given in the body is ignored; with no region named, none is shown.
    const named = await addLocation(h, user, await fake(), 'n', { region: 'mars-1' })
    expect((named.body.location as { region?: string }).region).toBeNull()

    const { regionFor, namedRegion, checkEndpoint } = await import('../src/locations/locations.js')
    expect(namedRegion('https://minio.example.org')).toBeNull()
    expect(namedRegion('https://s3.amazonaws.com')).toBe('us-east-1')
    expect(regionFor('https://s3.eu-west-2.amazonaws.com')).toBe('eu-west-2')
    expect(regionFor('https://s3-ap-southeast-1.amazonaws.com')).toBe('ap-southeast-1')
    expect(regionFor('https://s3.dualstack.us-west-2.amazonaws.com')).toBe('us-west-2')
    expect(regionFor('https://s3.us-west-004.backblazeb2.com')).toBe('us-west-004')
    expect(regionFor('https://abc.r2.cloudflarestorage.com')).toBe('auto')
    expect(regionFor('https://s3.amazonaws.com')).toBe('us-east-1')
    expect(regionFor('https://minio.example.org')).toBe('us-east-1')
    // Outside dev and test: https only, and no private hosts.
    expect(checkEndpoint('https://s3.eu-west-2.amazonaws.com')).toBeNull()
    for (const bad of [
      'http://s3.example.org',
      'https://localhost:9000',
      'https://127.0.0.1',
      'https://10.0.0.5',
      'https://[::1]',
      'https://169.254.169.254',
      'https://minio.internal',
      'https://minio',
      'https://s3.example.org/bucket',
      'https://key:secret@s3.example.org',
    ])
      expect(checkEndpoint(bad), bad).not.toBeNull()
    // Messages are for people.
    expect(checkEndpoint('http://s3.example.org')).toBe('The endpoint must start with https://.')
    expect(checkEndpoint('https://localhost')).toMatch(/must be a public address/)
    expect(checkEndpoint('http://127.0.0.1:9000', true)).toBeNull()
  })

  it('fails a location whose lifecycle rules delete under its prefix, and warns on others', async () => {
    const { h, user } = await setup()
    const f = await fake()
    const rule = (body: string) =>
      `<LifecycleConfiguration><Rule><ID>r</ID><Status>Enabled</Status>${body}</Rule></LifecycleConfiguration>`
    const check = async (xml: string | null | 'denied', prefix: string) => {
      f.lifecycle.xml = xml
      return (await addLocation(h, user, f, `l${Math.random()}`, { prefix })).body as unknown as {
        error?: string
        check: { ok: boolean; error: string | null; warnings: string[] }
        location: { status: string; lastError: string | null }
      }
    }
    // Expires everything: mirrors' objects would be deleted, so it isn't added.
    const all = await check(rule('<Filter></Filter><Expiration><Days>30</Days></Expiration>'), 'ul')
    expect(all.check.ok).toBe(false)
    expect(all.check.error).toMatch(/deletes objects under ul\//)
    expect(all.error).toBe(all.check.error)
    expect(all.location).toBeUndefined()
    // Expires another prefix, or only tagged objects: fine.
    const other = await check(
      rule('<Filter><Prefix>logs/</Prefix></Filter><Expiration><Days>1</Days></Expiration>'),
      'ul',
    )
    expect(other.check).toMatchObject({ ok: true, warnings: [] })
    const tagged = await check(
      rule(
        '<Filter><Tag><Key>tmp</Key><Value>1</Value></Tag></Filter><Expiration><Days>1</Days></Expiration>',
      ),
      'ul',
    )
    expect(tagged.check.ok).toBe(true)
    // A path under the prefix counts too; a transition only warns.
    const inner = await check(
      rule('<Filter><Prefix>ul/files/</Prefix></Filter><Expiration><Days>1</Days></Expiration>'),
      'ul',
    )
    expect(inner.check.ok).toBe(false)
    const cold = await check(
      rule(
        '<Prefix></Prefix><Transition><Days>30</Days><StorageClass>GLACIER</StorageClass></Transition>',
      ),
      'ul',
    )
    expect(cold.check.ok).toBe(true)
    expect(cold.check.warnings[0]).toMatch(/another storage class/)
    expect(cold.location.lastError).toMatch(/^Warning: /)
    const denied = await check('denied', '')
    expect(denied.check.ok).toBe(true)
    expect(denied.check.warnings[0]).toMatch(/can't read the bucket's lifecycle rules/)
  })

  it('re-checks locations daily from the sweep', async () => {
    const { h, user } = await setup()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'daily')
    const id = (loc.body as { location: { id: string } }).location.id
    const { recheckLocations } = await import('../src/locations/locations.js')
    expect(await recheckLocations(h.ports)).toBe(0)
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await h.ports.db
      .update(schema.storageLocations)
      .set({ checkedAt: dayAgo })
      .where(eq(schema.storageLocations.id, id))
    // The bucket broke meanwhile: the re-check says so.
    f.lifecycle.xml =
      '<LifecycleConfiguration><Rule><ID>x</ID><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>'
    expect(await recheckLocations(h.ports)).toBe(1)
    await h.drain()
    const [row] = await h.ports.db
      .select()
      .from(schema.storageLocations)
      .where(eq(schema.storageLocations.id, id))
    expect(row!.status).toBe('broken')
    expect(row!.checkedAt!.getTime()).toBeGreaterThan(dayAgo.getTime())
  })

  it('records errors, and catches up once the location works again', async () => {
    const { h, user, path } = await setup()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'm')
    await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    await h.drain()
    // The bucket goes away.
    await h.ports.db
      .update(schema.storageLocations)
      .set({ bucket: 'gone' })
      .where(eq(schema.storageLocations.id, loc.body.location.id))
    await push(h, user, path, {}, [book('later', 'later')])
    await h.drain()
    let m = (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!
    expect(m.state).toBe('error')
    expect(m.lastError).toMatch(/404|NoSuchBucket/)
    expect(m.lag).toBe(1)
    // Fixed: the sweep picks it up.
    await h.ports.db
      .update(schema.storageLocations)
      .set({ bucket: 'bucket' })
      .where(eq(schema.storageLocations.id, loc.body.location.id))
    await h.ports.jobs.enqueue({ type: 'maintenance.sweep' })
    await h.drain()
    m = (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!
    expect(m).toMatchObject({ state: 'active', lag: 0, lastError: null })
  })

  it('applies org defaults to existing and new collections', async () => {
    const { h, user, path } = await setup()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'org')
    const res = await h.request('/api/orgs/org/placements', {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    expect(res.status).toBe(201)
    // The same default twice is a conflict, not a second row.
    expect(
      (
        await h.request('/api/orgs/org/placements', {
          method: 'POST',
          user,
          json: { locationId: loc.body.location.id, sets: 'public' },
        })
      ).status,
    ).toBe(409)
    await h.drain()
    // Reads and publishes make the default concrete once per collection, however often they run.
    for (let i = 0; i < 3; i++) await placements(h, user, path)
    const mirrors = (await placements(h, user, path)).placements.filter((p) => p.role === 'mirror')
    expect(mirrors.length).toBe(1)
    expect(
      (
        await h.ports.db
          .select()
          .from(schema.placements)
          .where(eq(schema.placements.locationId, loc.body.location.id))
      ).length,
    ).toBe(2) // the org default and this collection's row
    const inherited = mirrors[0]!
    expect(inherited).toMatchObject({ syncedSeq: 2, lag: 0, inherited: true })
    // An inherited mirror goes with the default, not per collection.
    expect(
      (await h.request(`${path}/placements/${inherited.id}`, { method: 'DELETE', user })).status,
    ).toBe(409)
    await h.collection('later')
    await push(h, user, '/api/collections/org/later', { schemas: { Book } }, [book('x', 'y')])
    await h.drain()
    const later = await placements(h, user, '/api/collections/org/later')
    expect(later.placements.find((p) => p.role === 'mirror')).toMatchObject({
      syncedSeq: 1,
      lag: 0,
    })
    // Removing the default stops mirroring for the org's collections.
    const id = (
      (await (await h.request('/api/orgs/org/placements', { user })).json()) as {
        placements: { id: string }[]
      }
    ).placements[0]!.id
    expect(
      (await h.request(`/api/orgs/org/placements/${id}`, { method: 'DELETE', user })).status,
    ).toBe(204)
    expect((await placements(h, user, path)).placements.some((p) => p.role === 'mirror')).toBe(
      false,
    )
  })
})

describe.skipIf(!onV3)('bucket mirrors of v3 collections', () => {
  async function setupV3(opts: { public?: boolean } = {}) {
    const h = await harness()
    const user = await h.member()
    const c = await h.collection('books')
    if (opts.public !== false)
      await h.ports.db
        .update(schema.collections)
        .set({ public: true })
        .where(eq(schema.collections.id, c.id))
    const path = '/api/collections/org/books'
    const cover = 'cover bytes'
    expect(
      (await h.request(`${path}/assets/${sha(cover)}`, { method: 'PUT', user, body: cover }))
        .status,
    ).toBe(201)
    await push(h, user, path, { schemas: { Book } }, [
      ...Array.from({ length: 2500 }, (_, i) => book(`b${i}`, `T${i}`)),
      book('cover', 'with a cover', {
        data: { title: 'c', cover: attach(sha(cover)) },
      }),
    ])
    const v2 = await push(
      h,
      user,
      path,
      {},
      [book('b1', 'changed'), book('new', 'new')],
      [{ type: 'Book', id: 'b2' }],
    )
    return { h, user, c, path, cover, v2 }
  }

  function bucketStore(f: FakeS3, prefix: string) {
    const store = s3Store({
      endpoint: f.url,
      bucket: 'bucket',
      accessKeyId: 'AKID',
      secretAccessKey: 'secret',
    })
    return new PrefixedStore(store, prefix)
  }

  /** Every record of a version, as a reader of the store sees it. */
  async function records(store: Parameters<typeof v3.openView>[0], id: string, version?: number) {
    const view = await v3.openView(store, id, version === undefined ? {} : { version })
    const out: string[] = []
    for await (const r of v3.exportAll(store, view))
      out.push(`${r.type}/${r.id}/${r.hash}/${new TextDecoder().decode(r.line!)}`)
    return out
  }

  it('copies the collection, and the bucket reads as the server does with no database', async () => {
    const { h, user, c, path, cover, v2 } = await setupV3()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'mirror')
    expect(loc.status).toBe(201)
    const created = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    expect(created.status).toBe(201)
    await h.drain()
    const mirror = (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!
    expect(mirror).toMatchObject({ syncedSeq: 2, lag: 0, state: 'active', lastError: null })

    // The bucket holds the commits, signed and chained, and every version reads the same.
    const bucket = bucketStore(f, 'mirror')
    const head = await v3.verifyLog(bucket, c.id, { files: true })
    expect(head?.commit.number).toBe(2)
    expect(head?.id).toBe(v2.hash)
    // Each commit's receipt came with it (docs/protocol/v3.md 8.2), and is this server's.
    for (const n of [1, 2]) {
      const receipt = await v3.readReceipt(bucket, c.id, n)
      const stored = await v3.readCommit(bucket, c.id, n)
      expect(await v3.verifyReceipt(receipt!, stored!, [h.signer.publicKey])).toBe(true)
    }
    for (const version of [1, 2])
      expect(await records(bucket, c.id, version)).toEqual(
        await records(h.ports.stores.v3, c.id, version),
      )
    expect((await records(bucket, c.id)).filter((r) => r.startsWith('Book/')).length).toBe(2501)
    const asset = await bucket.get(`assets/${sha(cover)}`)
    expect(sha(await asset!.text())).toBe(sha(cover))

    // The next version copies only what it added.
    const before = f.requests.length
    await push(h, user, path, {}, [book('b5', 'again')])
    await h.drain()
    expect(
      (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!.syncedSeq,
    ).toBe(3)
    const puts = f.requests.slice(before).filter((r) => r.method === 'PUT').length
    expect(puts).toBeLessThan(10)
    expect(await records(bucket, c.id)).toEqual(await records(h.ports.stores.v3, c.id))
  })

  it('copies in budgeted steps without copying anything twice', async () => {
    const { h, user, c, path } = await setupV3()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'steps')
    mirrorConfig.fileBytesPerJob = 1
    await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    await h.drain()
    expect(
      (await placements(h, user, path)).placements.find((p) => p.role === 'mirror'),
    ).toMatchObject({ syncedSeq: 2, state: 'active' })
    const bucket = bucketStore(f, 'steps')
    expect(await records(bucket, c.id)).toEqual(await records(h.ports.stores.v3, c.id))
    const keys = [...f.objects.keys()].filter((k) => k.startsWith('steps/'))
    const puts = f.requests.filter((r) => r.method === 'PUT' && r.url.includes('/steps/')).length
    expect(puts).toBeLessThanOrEqual(keys.length + 5)
  })

  it('mirrors a private collection only to a location for private data', async () => {
    const { h, user, c, path } = await setupV3({ public: false })
    const f = await fake()
    const loc = await addLocation(h, user, f, 'priv')
    const refused = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as { error: string }).error).toBe(PRIVATE_COLLECTION_ERROR)
    const ok = await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public+private' },
    })
    expect(ok.status).toBe(201)
    await h.drain()
    expect(
      (await placements(h, user, path)).placements.find((p) => p.role === 'mirror'),
    ).toMatchObject({ syncedSeq: 2, state: 'active' })
    expect(await records(bucketStore(f, 'priv'), c.id)).toEqual(
      await records(h.ports.stores.v3, c.id),
    )
  })

  it('stops a public mirror once its collection is made private', async () => {
    const { h, user, c, path } = await setupV3()
    const f = await fake()
    const loc = await addLocation(h, user, f, 'pub')
    await h.request(`${path}/placements`, {
      method: 'POST',
      user,
      json: { locationId: loc.body.location.id, sets: 'public' },
    })
    await h.drain()
    await h.ports.db
      .update(schema.collections)
      .set({ public: false })
      .where(eq(schema.collections.id, c.id))
    const before = f.requests.filter((r) => r.method === 'PUT').length
    await push(h, user, path, {}, [book('later', 'private now')])
    await h.drain()
    const mirror = (await placements(h, user, path)).placements.find((p) => p.role === 'mirror')!
    expect(mirror).toMatchObject({
      syncedSeq: 2,
      state: 'error',
      lastError: PRIVATE_COLLECTION_ERROR,
    })
    expect(f.requests.filter((r) => r.method === 'PUT').length).toBe(before)
  })
})

describe('mirrors and webhooks of a transferred collection', () => {
  async function transferred(where: 'collection' | 'default') {
    const h = await harness()
    const user = await h.member()
    const c = await h.collection('books')
    await h.ports.db.insert(schema.organization).values({ id: 'org2', name: 'Two', slug: 'two' })
    await h.ports.db
      .insert(schema.member)
      .values({ organizationId: 'org2', userId: user, role: 'owner' })
    const [f, g] = [await fake(), await fake()]
    const mirror = async (org: string, fakeS3: FakeS3, on: 'collection' | 'default') => {
      const added = await h.request(`/api/orgs/${org}/locations`, {
        method: 'POST',
        user,
        json: {
          name: 'm',
          endpoint: fakeS3.url,
          bucket: 'bucket',
          prefix: 'm',
          accessKeyId: 'AKID',
          secretAccessKey: 'secret',
        },
      })
      const { location } = (await added.json()) as { location: { id: string } }
      const path =
        on === 'default' ? `/api/orgs/${org}/placements` : '/api/collections/org/books/placements'
      const res = await h.request(path, {
        method: 'POST',
        user,
        json: { locationId: location.id, sets: 'public+private' },
      })
      expect(res.status).toBe(201)
      return location.id
    }
    const old = await mirror('org', f, where)
    await mirror('two', g, 'default')
    await h.request('/api/collections/org/books/webhooks', {
      method: 'POST',
      user,
      json: { url: 'https://hooks.example.org/u' },
    })
    await push(h, user, '/api/collections/org/books', { schemas: { Book } }, [book('a', 'A')])
    await h.drain()
    const copied = f.objects.size
    expect(copied).toBeGreaterThan(1)
    const res = await h.request('/api/collections/org/books/transfer', {
      method: 'POST',
      user,
      json: { targetOrgSlug: 'two' },
    })
    expect(res.status).toBe(200)
    await h.drain()
    return { h, user, c, f, g, old, copied, path: '/api/collections/two/books' }
  }

  it.each(['collection', 'default'] as const)(
    "moves from the old owner's storage to the new owner's (%s)",
    async (where) => {
      const { h, user, f, g, copied, path } = await transferred(where)
      outboundCalls.length = 0
      await push(h, user, path, {}, [book('b', 'B')])
      await h.drain()
      expect(f.objects.size).toBe(copied)
      expect(g.objects.size).toBeGreaterThan(copied)
      const mirrors = (await placements(h, user, path)).placements.filter(
        (p) => p.role === 'mirror',
      )
      expect(mirrors).toEqual([expect.objectContaining({ state: 'active', lag: 0 })])
      // The webhook stays, off, for the new owner to turn on.
      expect(outboundCalls).toEqual([])
      const hooks = (await (await h.request(`${path}/webhooks`, { user })).json()) as {
        webhooks: { enabled: boolean }[]
      }
      expect(hooks.webhooks).toEqual([expect.objectContaining({ enabled: false })])
    },
  )

  it('copies nothing to a mirror left from an earlier owner', async () => {
    const { h, user, c, f, old, copied, path } = await transferred('collection')
    await h.ports.db
      .insert(schema.placements)
      .values({ collectionId: c.id, locationId: old, role: 'mirror', sets: 'public+private' })
    await queueMirrors(h.ports, c.id)
    await push(h, user, path, {}, [book('b', 'B')])
    await h.drain()
    expect(f.objects.size).toBe(copied)
    const mirrors = (await placements(h, user, path)).placements
    expect(mirrors).toContainEqual(
      expect.objectContaining({ state: 'error', lastError: OTHER_OWNER_ERROR }),
    )
  })
})
