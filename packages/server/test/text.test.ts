import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import { createApp, type RenderPage } from '../src/app.js'
import * as schema from '../src/db/schema.js'
import { cleanup, type Harness, harness } from './harness.js'

afterAll(cleanup)

const Claim = {
  type: 'object',
  description: 'One claim an article makes.',
  properties: {
    text: { type: 'string', description: 'The claim,\nin the words of the article.' },
    kind: { enum: ['fact', 'opinion'] },
    tags: { type: 'array', items: { type: 'string' } },
    source: { $ref: '#/definitions/link' },
    about: { allOf: [{ $ref: '#/definitions/link' }, { required: ['id'] }] },
    author: { type: 'object', properties: { name: {}, url: {} } },
  },
  required: ['text'],
  definitions: { link: { type: 'object' } },
}
const Empty = { type: 'object' }
const claim = (id: string, text: string) => ({ id, type: 'Claim', data: { text } })

async function push(h: Harness, user: string, body: object, records: object[]) {
  const base = '/api/collections/org/c'
  const open = await h.request(`${base}/push`, { method: 'POST', user, json: body })
  const sid = ((await open.json()) as { session_id: string }).session_id
  for (let i = 0; i < records.length; i += 100) {
    const r = await h.request(`${base}/push/${sid}/records`, {
      method: 'POST',
      user,
      ndjson: records.slice(i, i + 100),
    })
    expect(r.status).toBe(200)
  }
  const done = await h.request(`${base}/push/${sid}/commit`, { method: 'POST', user })
  expect(done.status).toBe(201)
}

async function setup(records: object[], isPublic = true) {
  const h = await harness()
  const user = await h.member()
  const c = await h.collection('c')
  await h.ports.db
    .update(schema.collections)
    .set({ public: isPublic })
    .where(eq(schema.collections.id, c.id))
  await push(
    h,
    user,
    {
      schemas: { Claim, Empty },
      metadata: { description: 'Claims.', license: 'CC0', readme: '# Read me\n\nHello.' },
    },
    records,
  )
  return { h, user, c }
}
const get = async (h: Harness, path: string, user?: string) => {
  const res = await h.request(path.replace('http://test', ''), user ? { user } : {})
  return { status: res.status, headers: res.headers, body: await res.text() }
}
const recordsIn = (body: string) =>
  body
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as Record<string, unknown>)

describe('a collection as plain text', () => {
  it('says what it holds and how to read it, with its few records', async () => {
    const { h } = await setup([claim('a', 'One'), claim('b/2 é', 'x'.repeat(5000))])
    const r = await get(h, '/org/c/llms.txt')
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(r.headers.get('x-robots-tag')).toBe('noindex')
    expect(r.body).toContain('# org/c\n\nClaims.\n')
    expect(r.body).toContain('Version: v1.0.0, the latest')
    expect(r.body).toContain('2 records of 2 types')
    expect(r.body).toContain('License: CC0')
    expect(r.body).toContain('# Read me\n\nHello.')
    // Types, their fields, and URLs written out.
    expect(r.body).toContain('### Claim (2 records)\n\nOne claim an article makes.')
    expect(r.body).toContain('- text: string, required. The claim, in the words of the article.')
    expect(r.body).toContain('- kind: one of "fact", "opinion"')
    expect(r.body).toContain('- tags: array of string')
    expect(r.body).toContain('- source: link')
    expect(r.body).toContain('- about: link')
    expect(r.body).toContain('- author: object (name, url)')
    expect(r.body).toContain('### Empty (0 records)')
    expect(r.body).toContain('http://test/org/c/v/1.0.0/records.txt?type=Claim')
    // The records, whole, each with a page that exists.
    const recs = recordsIn(r.body)
    expect(recs.map((x) => x.id)).toEqual(['a', 'b/2 é'])
    expect((recs[1]!.data as { text: string }).text).toHaveLength(5000)
    expect(recs[1]!.url).toBe('http://test/org/c/v/1.0.0/records/Claim/b%2F2%20%C3%A9')
    // The API URLs it names work.
    for (const [url] of r.body.matchAll(/http:\/\/test\/api\/collections\S+/g))
      expect((await get(h, url)).status).toBe(200)
  })

  it('pages through records, following the URL each page ends with', async () => {
    const all = Array.from({ length: 230 }, (_, i) =>
      claim(`r${String(i).padStart(3, '0')}`, i % 50 === 0 ? 'y'.repeat(30_000) : 'short'),
    )
    const { h } = await setup(all)
    expect((await get(h, '/org/c/llms.txt')).body).not.toContain('## All records')
    for (const start of ['/org/c/records.txt', '/org/c/v/1.0.0/records.txt?type=Claim']) {
      const seen: unknown[] = []
      let url: string | undefined = start
      let pages = 0
      while (url) {
        const r = await get(h, url)
        expect(r.status).toBe(200)
        expect(r.body.length).toBeLessThan(120_000)
        seen.push(...recordsIn(r.body).map((x) => x.id))
        url = /^Next page: (\S+)$/m.exec(r.body)?.[1]
        if (!url) expect(r.body).toContain('End of records.')
        expect(++pages).toBeLessThan(20)
      }
      expect(seen).toEqual(all.map((x) => x.id))
      expect(pages).toBeGreaterThan(2)
    }
  })

  it('sends readers of a large collection to the bulk routes', async () => {
    const { h, c } = await setup([claim('a', 'One')])
    // Its counts say it is large: enough to test the wording without the records.
    await h.ports.db
      .update(schema.versions)
      .set({ publicRecordCount: 20_000, publicTypeCounts: { Claim: 20_000 } })
      .where(eq(schema.versions.collectionId, c.id))
    const { body } = await get(h, '/org/c/llms.txt')
    expect(body).toContain('do not page through all of it')
    expect(body).not.toContain('a page at a time')
    expect(body).toContain('http://test/org/c/v/1.0.0/records/<type>/<id>')
    expect(body).toContain('/versions/v1.0.0/records.ndjson')
    expect((await get(h, '/org/c/records.txt')).body).toContain('This is a sample of a large set')
  })

  it('names a record too long to show, and goes on past it', async () => {
    const { h } = await setup([claim('a', 'z'.repeat(80_000)), claim('b', 'short')])
    const recs = recordsIn((await get(h, '/org/c/records.txt')).body)
    expect(recs.map((x) => x.id)).toEqual(['a', 'b'])
    expect(recs[0]!.data).toBeUndefined()
    expect(recs[0]!.omitted).toMatch(/Read it at its url/)
    // Nor does the collection's page claim to hold them all without saying so.
    expect((await get(h, '/org/c/llms.txt')).body.length).toBeLessThan(20_000)
  })

  it('answers in text for what is not there', async () => {
    const { h } = await setup([claim('a', 'One')])
    for (const path of [
      '/org/none/llms.txt',
      '/org/c/v/9.9.9/llms.txt',
      '/org/c/v/9.9.9/records.txt',
    ]) {
      const r = await get(h, path)
      expect([path, r.status]).toEqual([path, 404])
      expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    }
    const r = await get(h, '/org/c/records.txt?type=Nope')
    expect(r.body).toContain('No records.')
    expect(r.body).toContain('- Claim: http://test/org/c/v/1.0.0/records.txt?type=Claim')
    await h.collection('fresh')
    await h.ports.db.update(schema.collections).set({ public: true })
    expect((await get(h, '/org/fresh/llms.txt')).body).toContain('no versions yet')
    expect((await get(h, '/org/fresh/records.txt')).status).toBe(404)
  })

  it('shows a private collection to its members only, and lets no cache keep it', async () => {
    const { h, user } = await setup([claim('a', 'Secret')], false)
    for (const path of ['/org/c/llms.txt', '/org/c/records.txt', '/org/c/v/1.0.0/records.txt']) {
      const anon = await get(h, path)
      expect(anon.status).toBe(404)
      expect(anon.body).not.toContain('Secret')
      const mine = await get(h, path, user)
      expect(mine.status).toBe(200)
      expect(mine.body).toContain('Secret')
      expect(mine.headers.get('cache-control')).toBe('private, no-store')
    }
  })

  it('is kept in the page cache for anonymous readers until the collection changes', async () => {
    const { h, user, c } = await setup([claim('a', 'One')])
    const render = (async () => new Response('ui')) as RenderPage
    render.buildId = 'b1'
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: async () => null,
      renderPage: render,
    }))
    const fetchText = async () => {
      const res = await app.fetch(new Request('http://test/org/c/records.txt'))
      const body = await res.text()
      await new Promise((r) => setTimeout(r, 20))
      return { status: res.status, cache: res.headers.get('x-underlay-page-cache'), body }
    }
    expect((await fetchText()).cache).toBe('miss')
    expect(await fetchText()).toMatchObject({ cache: 'hit', status: 200 })
    await push(h, user, { base: 'v1.0.0' }, [claim('b', 'Two')])
    const after = await fetchText()
    expect(after.cache).toBe('miss')
    expect(after.body).toContain('Two')
    // Made private: not served from the cache.
    await h.ports.db
      .update(schema.collections)
      .set({ public: false, updatedAt: new Date() })
      .where(eq(schema.collections.id, c.id))
    expect((await fetchText()).status).toBe(404)
  })
})
