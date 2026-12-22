/**
 * SSR smoke test: the built renderPage (dist/server/entry-server.js) behind the
 * v2 app on Node, with a temp SQLite file and an in-memory bucket, seeded with an
 * org, a public and a private collection, and a version pushed through the push
 * API. Renders pages through app.fetch, so loaders reach the API in-process the
 * way they do in production.
 *
 *   pnpm --filter @underlay/web build && pnpm --filter @underlay/web smoke
 *
 * The server's ports are imported from its sources (as packages/server/test/harness.ts
 * builds them) because @underlay/server doesn't export them.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ed25519Signer,
  generateSigningKey,
  memoryStore,
  newSalt,
} from '../../protocol/src/index.ts'
import '../../server/src/handlers.ts'
import { createApp } from '../../server/src/app.ts'
import { MemoryCache } from '../../server/src/cache.ts'
import { openNodeDb } from '../../server/src/db/node.ts'
import * as schema from '../../server/src/db/schema.ts'
import { drainSqliteJobs, SqliteJobs } from '../../server/src/jobs.ts'
import type { Ports } from '../../server/src/ports.ts'
import { createStores } from '../../server/src/stores.ts'
// @ts-ignore: the built bundle has no declarations; its source is src/entry-server.tsx.
import { renderPage } from '../dist/server/entry-server.js'

const dir = await mkdtemp(join(tmpdir(), 'ul-web-smoke-'))
let failures = 0

try {
  const db = await openNodeDb(`file:${join(dir, 'db.sqlite')}`)
  const cache = new MemoryCache()
  const signer = await ed25519Signer(await generateSigningKey())
  const ports: Ports = {
    db,
    stores: createStores(db, cache, {
      bucket: memoryStore(),
      repoPrefix: 'repo',
      internalPrefix: 'internal',
    }),
    cache,
    signer: async () => signer,
    serverName: 'smoke',
    jobs: new SqliteJobs(db),
    waitUntil: (p) => void p.catch((err) => console.error(err)),
    outboundFetch: async () => new Response('ok'),
    publicAssets: { store: memoryStore(), baseUrl: 'https://assets.smoke.test' },
  }
  const app = createApp(() => ({
    ports,
    config: { appUrl: 'http://smoke.test', deployment: 'smoke' },
    // A session cookie naming the user, else anonymous. A cookie (not the server
    // tests' x-test-user header) because SSR loaders forward the page's Cookie.
    authenticate: async (req) => {
      const user = /(?:^|;\s*)test-user=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1]
      return user ? { userId: user, scope: 'session', collectionIds: null } : null
    },
    renderPage,
    // KF Auth stand-in: user "steward" is one; nobody else is.
    kf: {
      profile: async (userId) =>
        userId === 'steward' ? { name: 'Steward', image: null, role: 'admin' } : null,
      role: async (userId) => (userId === 'steward' ? 'admin' : null),
      address: async () => undefined,
      orgs: async () => [],
      entitled: async () => false,
      isConsoleCall: async () => false,
    },
  }))

  // --- Seed: org "org" with member u1, a public and a private collection.
  await db.insert(schema.organization).values({ id: 'org1', name: 'Smoke Org', slug: 'org' })
  await db.insert(schema.user).values({ id: 'u1', name: 'Ada', email: 'u1@example.org' })
  await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u1', role: 'owner' })
  await db
    .insert(schema.user)
    .values({ id: 'steward', name: 'Steward', email: 'steward@example.org' })
  for (const [slug, isPublic] of [
    ['authors', true],
    ['secret', false],
  ] as const) {
    const [c] = await db
      .insert(schema.collections)
      .values({
        organizationId: 'org1',
        slug,
        name: slug,
        public: isPublic,
        privateSalt: newSalt(),
      })
      .returning()
    await db.insert(schema.placements).values({
      collectionId: c!.id,
      locationId: schema.PLATFORM_LOCATION_ID,
      role: 'primary',
      sets: 'public+private',
    })
  }

  const call = (path: string, init: RequestInit = {}, user?: string) => {
    const headers = new Headers(init.headers)
    if (user) headers.set('cookie', `test-user=${user}`)
    return app.fetch(new Request(`http://smoke.test${path}`, { ...init, headers }))
  }

  // --- Push v1.0.0 through the push API.
  const base = '/api/collections/org/authors'
  const Author = {
    type: 'object',
    properties: { name: { type: 'string' }, born: { type: 'integer' }, influence: {} },
    required: ['name'],
  }
  let res = await call(
    `${base}/push`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schemas: { Author },
        message: 'First load of authors',
        metadata: { readme: '# Authors\n\nPeople who wrote things. <script>alert(1)</script>' },
      }),
    },
    'u1',
  )
  if (res.status !== 200) throw new Error(`push open: ${res.status} ${await res.text()}`)
  const { session_id: sid } = (await res.json()) as { session_id: string }
  res = await call(
    `${base}/push/${sid}/records`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
      body: [
        { id: 'ada', type: 'Author', data: { name: 'Ada Lovelace', born: 1815 } },
        {
          id: 'alan',
          type: 'Author',
          data: {
            name: 'Alan Turing',
            born: 1912,
            influence: { $link: `ul:rec:${'a'.repeat(64)}`, type: 'Author', id: 'ada' },
          },
        },
        { id: 'kurt', type: 'Author', data: { name: 'Kurt Gödel' }, private: true },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n'),
    },
    'u1',
  )
  if (res.status !== 200) throw new Error(`push records: ${res.status} ${await res.text()}`)
  res = await call(`${base}/push/${sid}/commit`, { method: 'POST' }, 'u1')
  if (res.status !== 201) throw new Error(`push commit: ${res.status} ${await res.text()}`)
  const version = (await res.json()) as { semver: string }
  // Post-publish jobs (the reference log behind provenance) run from the jobs table.
  await drainSqliteJobs(ports)
  console.log(`seeded org/authors ${version.semver}`)

  // --- A storage location and a mirror of org/authors that failed, written as
  // rows (adding one through the API needs LOCATION_KEY and a reachable bucket).
  // After the drain, so no mirror job tries to reach it. u2 is a plain member.
  await db.insert(schema.storageLocations).values({
    id: 'loc1',
    organizationId: 'org1',
    kind: 's3',
    name: 'Archive bucket',
    endpoint: 'https://s3.example.org',
    bucket: 'archive',
    prefix: 'ul',
    credentials: 'sealed-credentials',
    region: 'us-east-1',
    status: 'active',
  })
  const authors = (await db.select().from(schema.collections)).find((c) => c.slug === 'authors')
  await db.insert(schema.placements).values({
    collectionId: authors!.id,
    locationId: 'loc1',
    role: 'mirror',
    sets: 'public',
    state: 'error',
    lastError: 'Access Denied',
  })
  await db.insert(schema.user).values({ id: 'u2', name: 'Bea', email: 'u2@example.org' })
  await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u2', role: 'member' })
  console.log('seeded a storage location and a mirror\n')

  // --- An org logo, uploaded the way the settings page sends it.
  const form = new FormData()
  const pngBytes = new Uint8Array(64).fill(7)
  pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  form.append('avatar', new File([pngBytes], 'logo.png', { type: 'image/png' }))
  res = await call('/api/accounts/org/avatar', { method: 'POST', body: form }, 'u1')
  if (res.status !== 200) throw new Error(`avatar upload: ${res.status} ${await res.text()}`)
  const { avatarUrl } = (await res.json()) as { avatarUrl: string }
  console.log(`uploaded a logo: ${avatarUrl}\n`)

  // --- Two uses: a public one listing org/authors and the private collection, and a
  // private one made for the org.
  const declare = async (user: string, body: Record<string, unknown>) => {
    const r = await call(
      '/api/uses',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      user,
    )
    if (r.status !== 201) throw new Error(`declare use: ${r.status} ${await r.text()}`)
    return ((await r.json()) as { id: string }).id
  }
  const atlasId = await declare('u1', {
    name: 'Authors Atlas',
    description: 'Every author on a map.',
    link: 'https://atlas.example.org/',
    collections: [{ collection: 'org/authors', major: true }, 'org/secret'],
    webhookUrl: 'https://hooks.example.org/atlas',
  })
  const toolId = await declare('u1', {
    name: 'Review Tool',
    public: false,
    org: 'org',
    collections: ['org/secret'],
  })
  res = await call(
    '/api/accounts/org/pinned-uses',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: [toolId, atlasId] }),
    },
    'u1',
  )
  if (res.status !== 200) throw new Error(`pin uses: ${res.status} ${await res.text()}`)
  for (const path of ['/api/collections/org/authors/star', `/api/uses/${atlasId}/star`]) {
    res = await call(path, { method: 'PUT' }, 'u2')
    if (res.status !== 200) throw new Error(`star: ${res.status} ${await res.text()}`)
  }
  console.log('declared two uses, starred two things\n')

  // --- Pages.
  // A record hash and a schema id, for the provenance and schema pages.
  const page = (await (await call(`${base}/versions/latest/records?type=Author`)).json()) as {
    records: { id: string; hash: string }[]
  }
  const adaHash = page.records.find((r) => r.id === 'ada')!.hash
  const schemas = (await (await call(`${base}/schemas`)).json()) as {
    schemas?: { schemaId: string }[]
  }
  const schemaId = schemas.schemas?.[0]?.schemaId ?? '1'

  interface Check {
    path: string
    status: number
    has?: string[]
    lacks?: string[]
    location?: string
    user?: string
  }
  const checks: Check[] = [
    {
      path: '/',
      status: 200,
      has: ['radically accessible</span>', 'Using the data', 'authors', '<title>Underlay</title>'],
    },
    {
      path: '/explore',
      status: 200,
      has: ['Search public collections', '>authors<', 'Smoke Org', 'v1.0.0'],
      lacks: ['secret'],
    },
    {
      path: '/explore?q=smoke',
      status: 200,
      has: ['Organizations', 'Smoke Org', '>authors<'],
      lacks: ['secret'],
    },
    {
      path: '/org/authors',
      status: 200,
      has: [
        '<title>org/authors · Underlay</title>',
        'v1.0.0',
        'People who wrote things.',
        '&lt;script&gt;alert(1)&lt;/script&gt;',
        'Author',
        '2 records',
        'ulv2:',
      ],
      lacks: ['<script>alert(1)</script>'],
    },
    // Agents: the site's guide and the collection's plain-text page, in the head and the page.
    {
      path: '/org/authors',
      status: 200,
      has: [
        'title="Guide for AI agents" href="/llms.txt"',
        'for AI agents" href="/org/authors/llms.txt"',
        'read this collection as plain text, with full records',
      ],
    },
    {
      path: '/org/authors/v/1.0.0/records?type=Author',
      status: 200,
      has: [
        'read these records as plain text, with full values',
        'for AI agents" href="/org/authors/v/1.0.0/llms.txt"',
        'href="/org/authors/records.txt?type=Author"',
      ],
    },
    { path: '/explore', status: 200, lacks: ['as plain text, with full'] },
    {
      path: '/org/authors/llms.txt',
      status: 200,
      has: ['# org/authors', 'People who wrote things.', '"name":"Ada Lovelace"'],
      lacks: ['Kurt', '<html'],
    },
    { path: '/org/secret/llms.txt', status: 404, lacks: ['<html'] },
    // Members see the private set too.
    { path: '/org/authors', status: 200, has: ['3 records'], user: 'u1' },
    {
      path: '/org/authors/records',
      status: 200,
      has: ['Records — org/authors', 'Ada Lovelace', 'Alan Turing', '1815'],
      lacks: ['Kurt'],
    },
    {
      path: '/org/authors/records?type=Author&page=1',
      status: 200,
      has: ['Ada Lovelace', 'Kurt Gödel'],
      user: 'u1',
    },
    {
      path: '/org/authors/versions',
      status: 200,
      has: ['Versions — org/authors', 'v1.0.0', 'First load of authors', 'ulv2:'],
    },
    {
      path: '/org/authors/v/1.0.0/records',
      status: 200,
      has: ['Ada Lovelace', `ul:rec:${'a'.repeat(8)}…`],
    },
    // A record's page: its data and history; rows link to it. It no longer links to where
    // else the record appears (the reference index does not cover v3 collections yet).
    {
      path: '/org/authors/v/1.0.0/records/Author/ada',
      status: 200,
      has: ['Ada Lovelace', 'History in this collection', 'added'],
      lacks: ['where else it appears'],
    },
    // A record with a link: its ul: id, the copy buttons, and the link listed to follow.
    {
      path: '/org/authors/v/1.0.0/records/Author/alan',
      status: 200,
      has: ['ul:rec:', 'Copy as $link', 'Links', `ul:rec:${'a'.repeat(12)}`, '/api/links/resolve?'],
    },
    { path: '/org/authors/v/1.0.0/records/Author/kurt', status: 404 },
    { path: '/org/authors/v/1.0.0/records/Author/kurt', status: 200, has: ['Kurt'], user: 'u1' },
    {
      path: '/org/authors/records?type=Author',
      status: 200,
      has: ['/org/authors/v/1.0.0/records/Author/ada'],
    },
    { path: '/org/authors/v/v1.0.0', status: 302, location: '/org/authors/v/1.0.0' },
    { path: '/%2Fexample.org/authors/v/v1.0.0', status: 302, location: '/' },
    { path: '/org/authors/schemas', status: 200, has: ['Author', 'born', 'integer'] },
    { path: '/org/authors/assets', status: 200, has: ['Assets — org/authors', 'No assets'] },
    { path: '/org/authors/v/1.0.0/assets', status: 200, has: ['Assets 1.0.0 — org/authors'] },
    // The Files tab was renamed Assets: its old URLs redirect.
    { path: '/org/authors/files?token=x', status: 301, location: '/org/authors/assets?token=x' },
    { path: '/org/authors/v/1.0.0/files', status: 301, location: '/org/authors/v/1.0.0/assets' },
    {
      path: '/org/authors/v/1.0.0?tab=files',
      status: 302,
      location: '/org/authors/v/1.0.0/assets',
    },
    { path: '/org', status: 200, has: ['Smoke Org', 'authors'], lacks: ['secret'] },
    // Uses: the org's sidebar, its Used by tab, the collection's, a use's page, the form.
    {
      path: '/org',
      status: 200,
      has: ['Used by', 'Authors Atlas', 'All 1', 'Use this data'],
      lacks: ['Review Tool', 'Edit pins'],
    },
    {
      path: '/org',
      status: 200,
      has: ['Review Tool', 'Authors Atlas', 'All 2', 'Edit pins'],
      user: 'u1',
    },
    // A plain member sees the org's private use, but can't change the pins.
    { path: '/org', status: 200, has: ['Review Tool', 'All 2'], lacks: ['Edit pins'], user: 'u2' },
    {
      path: '/org?tab=used-by',
      status: 200,
      has: [
        'Smoke Org&#x27;s collections',
        'Authors Atlas',
        'atlas.example.org',
        'a private collection',
      ],
      lacks: ['Review Tool', 'org/secret'],
    },
    {
      path: '/org/authors/used-by',
      status: 200,
      has: [
        'href="https://atlas.example.org/" target="_blank" rel="noopener noreferrer nofollow ugc"',
        '(opens in a new tab)',
        'Used by — org/authors',
        'Built using this collection',
        'Authors Atlas',
        'Use this collection',
      ],
      // The private collection the use also lists is a count, never a name.
      lacks: ['org/secret', 'Review Tool'],
    },
    {
      path: `/uses/${atlasId}`,
      status: 200,
      has: [
        'Authors Atlas',
        'Every author on a map.',
        'Ada',
        'org/authors',
        'A private collection',
      ],
      lacks: ['>Edit<', 'hooks.example.org', 'notify on', 'org/secret'],
    },
    // A plain member: no editing, hiding, or webhook on someone else's use.
    {
      path: `/uses/${atlasId}`,
      status: 200,
      has: ['Authors Atlas', 'org/secret'],
      lacks: ['>Edit<', 'Hide from', 'Take over', 'hooks.example.org', 'notify on'],
      user: 'u2',
    },
    {
      path: `/uses/${atlasId}`,
      status: 200,
      has: [
        '>Edit<',
        'org/secret',
        'hooks.example.org/atlas',
        'notify on',
        'major',
        'Hide from Smoke Org',
      ],
      user: 'u1',
    },
    { path: `/uses/${toolId}`, status: 404 },
    // One owner line: the org; who declared it shows only to those who manage it.
    {
      path: `/uses/${toolId}`,
      status: 200,
      has: ['Review Tool', 'Private', '>Listed by<', 'Smoke Org'],
      lacks: ['>Made by<', '>For<', '>Owner<', ', by Ada'],
      user: 'u2',
    },
    { path: `/uses/${toolId}`, status: 200, has: [', by Ada'], user: 'u1' },
    {
      path: '/uses/new?collection=org/authors',
      status: 200,
      has: ['Declare new use', 'org/authors'],
      user: 'u1',
    },
    { path: '/uses/new', status: 302, location: '/login?return_to=%2Fuses%2Fnew' },
    // A declare link keeps its collection through sign-in.
    {
      path: '/uses/new?collection=org/authors',
      status: 302,
      location: '/login?return_to=%2Fuses%2Fnew%3Fcollection%3Dorg%2Fauthors',
    },
    // Use this data leads with declaring: signed out, through sign-in and back.
    {
      path: '/org/authors',
      status: 200,
      has: ['Use this data', '/login?return_to=%2Fuses%2Fnew%3Fcollection%3Dorg%252Fauthors'],
      lacks: ['>Subscribe<'],
    },
    {
      path: '/org/authors',
      status: 200,
      has: ['/uses/new?collection=org%2Fauthors'],
      user: 'u1',
    },
    // The org page's Use this data offers its collections to tick.
    { path: '/org', status: 200, has: ['/uses/new?from=org'], user: 'u1' },
    {
      path: '/uses/new?from=org',
      status: 200,
      has: ['Declare new use', 'type="checkbox"', 'org/authors', 'org/secret'],
      user: 'u1',
    },
    {
      path: '/uses/new?from=org',
      status: 200,
      has: ['org/authors'],
      lacks: ['org/secret'],
      user: 'steward',
    },
    {
      path: '/starred',
      status: 200,
      has: ['Starred', 'org/authors', 'Authors Atlas'],
      user: 'u2',
    },
    { path: '/starred', status: 302, location: '/login?return_to=%2Fstarred' },
    {
      path: '/org/authors/used-by',
      status: 200,
      has: ['aria-pressed="true"', 'Starred'],
      user: 'u2',
    },
    { path: '/org/authors/used-by', status: 200, lacks: ['Add to your Starred list'] },
    {
      path: `/uses/${atlasId}/edit`,
      status: 200,
      has: ['Edit use', 'Authors Atlas', 'hooks.example.org/atlas', 'Notify on', 'Delete this use'],
      user: 'u1',
    },
    { path: `/uses/${atlasId}/edit`, status: 404, user: 'u2' },
    {
      path: '/settings/uses',
      status: 200,
      has: ['My uses', 'Authors Atlas', 'Review Tool'],
      user: 'u1',
    },
    { path: '/org/settings/uses', status: 200, has: ['Our uses', 'Review Tool'], user: 'u1' },
    {
      path: '/org/settings/uses',
      status: 200,
      // Members may see the org's uses (its private ones show them anyway); the list is
      // for owners and admins.
      has: ['Only organization owners and admins can see this.'],
      user: 'u2',
    },
    {
      path: '/org/settings/page',
      status: 200,
      has: ['Pinned under Used by', 'Review Tool', 'Pinned collections'],
      // One button saves the page, pins included.
      lacks: ['Save pins'],
      user: 'u1',
    },
    { path: `/records/${adaHash}`, status: 200, has: ['Ada Lovelace', 'org/authors'] },
    { path: '/records/abc123', status: 404 },
    { path: `/schemas/${schemaId}`, status: 200, has: ['born', 'org/authors'] },
    { path: '/schemas', status: 200, has: ['Schemas'] },
    { path: '/protocol', status: 301, location: '/docs/protocol' },
    // /docs/protocol leads to the current version's pages; the old page URLs, to version 3's.
    { path: '/docs/protocol', status: 302, location: '/docs/protocol/v3' },
    { path: '/docs/protocol/records', status: 301, location: '/docs/protocol/v3/records' },
    { path: '/docs/protocol/versions', status: 301, location: '/docs/protocol/v3/versions' },
    {
      path: '/docs/protocol/repositories',
      status: 301,
      location: '/docs/protocol/v3/repositories',
    },
    {
      path: '/docs/protocol/push-and-pull',
      status: 301,
      location: '/docs/protocol/v3/push-and-pull',
    },
    // The protocol section shares the docs nav.
    {
      path: '/docs/protocol/v3',
      status: 200,
      has: [
        'The Underlay protocol',
        'docs-nav',
        'Protocol v3 · Overview',
        'Push and pull',
        'Sections 2 to 5',
      ],
      lacks: ['v2 §', 'href="/docs/protocol/records"'],
    },
    {
      path: '/docs/protocol/v3/records',
      status: 200,
      has: ['Input rules', 'duplicate_key', 'Protocol v3 · Sections 2 to 5'],
      lacks: ['v2&rsquo;s', 'Unlike v2'],
    },
    {
      path: '/docs/protocol/v3/versions',
      status: 200,
      has: ['ul:ver:', 'Sorted-record-files', 'Protocol v3 · Sections 6, 7, and 10'],
    },
    {
      path: '/docs/protocol/v3/records',
      status: 200,
      has: ['Underlay ids', 'ul:asset:', 'Asset references', '$file references', 'is not read'],
      lacks: ['ul:file:', 'read the same way'],
    },
    { path: '/docs/api/records', status: 200, has: ['Links in records', 'GET /api/links/resolve'] },
    // The Files API page is now the Assets API page: its old URL redirects.
    { path: '/docs/api/files', status: 301, location: '/docs/api/assets' },
    {
      path: '/docs/api/assets',
      status: 200,
      has: [
        'Assets API',
        'POST /api/collections/:owner/:slug/assets/presign',
        'Asset references in records',
        // The old names, said once, for clients written before.
        'Renamed in November 2026',
      ],
      // filesNeeded as a field of an example body, rather than in that list.
      lacks: ['&quot;filesNeeded&quot;', '"filesNeeded"', 'answers at <code>/files/</code>'],
    },
    {
      path: '/docs/protocol/v3/repositories',
      status: 200,
      has: ['Layout files', 'Rebuilds', 'Protocol v3 · Sections 9, 11, and 12, and Appendix C'],
    },
    {
      path: '/docs/protocol/v3/push-and-pull',
      status: 200,
      has: ['Delta push', 'Clients without a copy', 'Protocol v3 · Section 8 and underlay.org'],
    },
    { path: '/docs', status: 200 },
    { path: '/cli', status: 301, location: '/docs/cli' },
    {
      path: '/docs/cli',
      status: 200,
      has: ['The Underlay CLI', '/cli/install.sh | sh', 'Servers'],
    },
    {
      path: '/docs/cli/guide',
      status: 200,
      has: [
        'What is kept on your machine',
        'What a script declares',
        'Keys',
        '$UNDERLAY_OUT/assets/',
      ],
    },
    { path: '/docs/cli/commands', status: 200, has: ['underlay push'] },
    { path: '/docs/api/records', status: 200, has: ['/api/schemas', 'Visibility'] },
    { path: '/docs/api/sync-and-integrations', status: 200, has: ['Tree sync', 'Webhooks'] },
    {
      path: '/docs/uses',
      status: 200,
      has: [
        'Declaring uses',
        'Who it’s listed by',
        'Changing Listed by',
        'Handing it on',
        'Your own pushes',
        'POST /api/uses',
      ],
      lacks: ['manager', 'Take over'],
    },
    { path: '/docs/api/uses', status: 200, has: ['Uses API', 'GET /api/uses/:id/deliveries'] },
    { path: '/org/secret', status: 404 },
    { path: '/org/secret', status: 200, has: ['secret'], user: 'u1' },
    { path: '/org/nope', status: 404 },
    { path: '/no/such/page/here', status: 404 },
    { path: '/signup', status: 302, location: '/login' },
    { path: '/dashboard', status: 302, location: '/login?return_to=%2Fdashboard' },
    { path: '/dashboard', status: 200, has: ['authors', 'secret'], user: 'u1' },
    // Account and org settings (their data comes from /api/accounts/*).
    { path: '/settings', status: 200, has: ['<title>Settings · Underlay</title>'], user: 'u1' },
    { path: '/settings', status: 302, location: '/login?return_to=%2Fsettings' },
    { path: '/settings/sessions', status: 200, has: ['Active sessions'], user: 'u1' },
    { path: '/org/settings', status: 200, has: ['Settings — org', 'Smoke Org'], user: 'u1' },
    // A key made on an organization's page is for that organization; one made in the
    // account's settings is for all of the person's organizations.
    {
      path: '/org/settings/keys',
      status: 200,
      has: ['All collections in Smoke Org', 'works only in this organization'],
      lacks: ['in every organization'],
      user: 'u1',
    },
    {
      path: '/settings/keys',
      status: 200,
      has: ['All collections, in all your organizations'],
      user: 'u1',
    },
    {
      path: '/org/settings/members',
      status: 200,
      has: ['Members — org', 'Add members', 'Invite with a link'],
      user: 'u1',
    },
    { path: '/new-org', status: 200, user: 'u1' },
    { path: '/invitations/accept?invitation=x', status: 200, has: ['Organization Invitation'] },
    // Links copied before ?token= became ?invitation= (?token= is an API key).
    {
      path: '/invitations/accept?token=x',
      status: 302,
      location: '/invitations/accept?invitation=x',
    },
    { path: '/report', status: 200, has: ['Report content', 'What is wrong'] },
    // Steward pages: a rail of sections for stewards; everyone else is told no.
    { path: '/admin/abuse', status: 200, has: ['only available to admins'], user: 'u1' },
    {
      path: '/admin',
      status: 200,
      has: ['only available to admins'],
      lacks: ['Holdings'],
      user: 'u1',
    },
    { path: '/superadmin', status: 301, location: '/admin' },
    {
      path: '/admin',
      status: 200,
      has: ['Holdings', 'Needs attention', 'Organizations', 'Corpus', 'Billing', 'Operations'],
      user: 'steward',
    },
    { path: '/admin?days=7', status: 200, has: ['Last 7 days', 'API calls'], user: 'steward' },
    { path: '/admin/orgs', status: 200, has: ['Smoke Org', '/admin/orgs/org'], user: 'steward' },
    {
      path: '/admin/orgs/org',
      status: 200,
      has: ['Smoke Org', 'authors', 'Members (2)', 'u1@example.org'],
      user: 'steward',
    },
    { path: '/admin/corpus', status: 200, has: ['Record types', 'Author'], user: 'steward' },
    { path: '/admin/billing', status: 200, has: ['Counter health', 'Smoke Org'], user: 'steward' },
    {
      path: '/admin/operations',
      status: 200,
      has: ['Storage locations', 'Archive bucket', 'Tools'],
      user: 'steward',
    },
    {
      path: '/admin/cleanup',
      status: 200,
      has: ['Waiting to be cleaned', 'Mark and sweep', 'No runs yet'],
      user: 'steward',
    },
    { path: '/admin/explore', status: 200, has: ['Explore page'], user: 'steward' },
    { path: '/admin/abuse', status: 200, has: ['Open reports'], user: 'steward' },
    // Mirrors in collection settings: status for members, actions for admins.
    {
      path: '/org/authors/settings',
      status: 200,
      has: [
        'Storage and mirrors',
        'Underlay storage',
        'Archive bucket',
        'archive/ul',
        'Access Denied',
        '0 of 1',
        '1 version behind',
        'Sync now',
        'Remove',
      ],
      user: 'u1',
    },
    {
      path: '/org/authors/settings',
      status: 200,
      has: ['Archive bucket', 'Access Denied'],
      lacks: ['Sync now', 'Add mirror'],
      user: 'u2',
    },
    // The org's settings: the logo it has (sized through /img), and the upload form for owners.
    {
      path: '/org/settings',
      status: 200,
      has: [
        `src="/img/256/${avatarUrl.slice('https://assets.smoke.test/'.length)}"`,
        'Replace logo',
        'Remove',
        'GIFs must be 1 MiB or smaller',
      ],
      user: 'u1',
    },
    { path: '/org', status: 200, has: [avatarUrl] },
    // The org's page: its collections as a list (nothing pinned, so no cards), the same
    // shape for one collection as for many.
    {
      path: '/org',
      status: 200,
      has: ['Smoke Org', 'org/authors', 'All collections', 'Use this data'],
      lacks: ['org/secret', 'Kurt', 'Pinned', 'Search collections', 'href="#use"'],
    },
    // A member sees both collections, as cards under the org's numbers.
    {
      path: '/org',
      status: 200,
      has: ['org/authors', 'org/secret', '3 records', 'Private', 'Settings'],
      lacks: ['A record'],
      user: 'u1',
    },
    { path: '/org?tab=activity', status: 200, has: ['authors', 'v1.0.0'] },
    {
      path: '/org/settings',
      status: 200,
      has: ['Tagline', 'About'],
      lacks: ['Cover color'],
      user: 'u1',
    },
    // The org's page settings: their own page, not a section of the profile.
    {
      path: '/org/settings/page',
      status: 200,
      has: ['Cover image', 'Cover color', 'Pinned collections', 'Provenance note'],
      user: 'u1',
    },
    {
      path: '/org/settings/page',
      status: 302,
      location: '/login?return_to=%2Forg%2Fsettings%2Fpage',
    },
    // The org's storage page: owners and admins only, credentials never shown.
    {
      path: '/org/settings/storage',
      status: 200,
      has: [
        'Storage locations',
        'Archive bucket',
        'https://s3.example.org · archive/ul',
        'us-east-1',
        'Re-check',
        'Add a storage location',
        'Default mirrors',
        'Add default mirror',
      ],
      // Restore is gone, and access is always read and write.
      lacks: ['sealed-credentials', 'Restore a collection', 'Write only', 'locRegion'],
      user: 'u1',
    },
    {
      path: '/org/settings/storage',
      status: 200,
      has: ['Only organization owners and admins manage storage.'],
      lacks: ['Archive bucket'],
      user: 'u2',
    },
    {
      path: '/org/settings/storage',
      status: 302,
      location: '/login?return_to=%2Forg%2Fsettings%2Fstorage',
    },
  ]

  for (const c of checks) {
    const r = await call(c.path, {}, c.user)
    // React separates adjacent text nodes with <!-- -->; match the visible text.
    const body = (await r.text()).replaceAll('<!-- -->', '')
    const problems: string[] = []
    if (r.status !== c.status) problems.push(`status ${r.status}, expected ${c.status}`)
    if (c.location && r.headers.get('location') !== c.location) {
      problems.push(`location ${r.headers.get('location')}, expected ${c.location}`)
    }
    if (c.path.endsWith('.txt')) {
      if (!r.headers.get('content-type')?.startsWith('text/plain')) problems.push('not plain text')
    } else if (c.status === 200) {
      if (!r.headers.get('content-type')?.startsWith('text/html')) problems.push('not HTML')
      // Every rendered page hydrates: the router data and the built client entry.
      for (const s of ['window.__staticRouterHydrationData=', '/assets/entry-client-']) {
        if (!body.includes(s)) problems.push(`missing ${JSON.stringify(s)}`)
      }
    }
    for (const s of c.has ?? [])
      if (!body.includes(s)) problems.push(`missing ${JSON.stringify(s)}`)
    for (const s of c.lacks ?? []) if (body.includes(s)) problems.push(`has ${JSON.stringify(s)}`)
    const label = `${c.path}${c.user ? ` (as ${c.user})` : ''}`
    if (problems.length) {
      failures++
      console.log(`FAIL ${label}\n     ${problems.join('\n     ')}`)
    } else {
      console.log(`ok   ${label}  ${r.status}  ${body.length} bytes`)
    }
  }

  // Metadata fields can be any JSON value: the page shows without the odd ones.
  const edit = await call(
    `${base}/metadata`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ readme: { a: 1 }, description: [{ b: 2 }], tags: [{ c: 3 }, 'kept'] }),
    },
    'u1',
  )
  const odd = await call('/org/authors')
  if (!edit.ok || odd.status !== 200 || !(await odd.text()).includes('kept')) {
    failures++
    console.log(`FAIL odd metadata: edit ${edit.status}, page ${odd.status}`)
  } else console.log('ok   odd metadata')
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
