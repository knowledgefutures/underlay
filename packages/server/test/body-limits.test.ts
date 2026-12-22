import { createHash } from 'node:crypto'

import { afterAll, expect, it } from 'vitest'

import { MAX_JSON_BYTES } from '../src/api/body.js'
import { createApp } from '../src/app.js'
import { SMALL_UPLOAD_BYTES } from '../src/files/files.js'
import { cleanup, harness } from './harness.js'

afterAll(cleanup)

const sha = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')

/** A body of `total` bytes sent in pieces with no length given, counting what is read. */
function pieces(total: number, first = '') {
  const read = { bytes: 0 }
  const chunk = new TextEncoder().encode(' '.repeat(64 * 1024))
  const body = new ReadableStream<Uint8Array>(
    {
      pull(ctl) {
        if (read.bytes >= total) return ctl.close()
        const next = read.bytes === 0 && first ? new TextEncoder().encode(first) : chunk
        read.bytes += next.byteLength
        ctl.enqueue(next)
      },
    },
    { highWaterMark: 0 },
  )
  return { body, read }
}

it('stops reading a record batch or a presign list at its limit', async () => {
  const h = await harness()
  const user = await h.member()
  await h.collection('lib')
  for (const [path, max] of [
    ['/api/records/batch', 64 * 1024],
    ['/api/collections/org/lib/assets/presign', 256 * 1024],
  ] as const) {
    const { body, read } = pieces(16 * 1024 * 1024, '{"hashes":[')
    const res = await h.app.fetch(
      new Request(`http://test${path}`, {
        method: 'POST',
        headers: { 'x-test-user': user },
        body,
        duplex: 'half',
      } as RequestInit),
    )
    expect(res.status, path).toBe(413)
    expect(read.bytes).toBeLessThan(max + 256 * 1024)
  }
  // The most hashes each takes still fit.
  const hashes = (n: number) => Array.from({ length: n }, (_, i) => `ul:asset:${sha(String(i))}`)
  const batch = await h.request('/api/records/batch', {
    method: 'POST',
    json: { hashes: hashes(100) },
  })
  expect(batch.status).toBe(200)
  const presign = await h.request('/api/collections/org/lib/assets/presign', {
    method: 'POST',
    user,
    json: { hashes: hashes(500) },
  })
  expect(presign.status).toBe(200)
})

it('limits the JSON body of every other route', async () => {
  const h = await harness()
  const user = await h.member()
  await h.collection('lib')
  const { body, read } = pieces(16 * 1024 * 1024, '{"hash":"')
  const res = await h.app.fetch(
    new Request('http://test/api/collections/org/lib/assets/uploads', {
      method: 'POST',
      headers: { 'x-test-user': user },
      body,
      duplex: 'half',
    } as RequestInit),
  )
  expect(res.status).toBe(400)
  expect(read.bytes).toBeLessThan(MAX_JSON_BYTES + 256 * 1024)
})

it('limits the body of the auth routes, and passes a smaller one on unchanged', async () => {
  const h = await harness()
  const app = createApp(() => ({
    ports: h.ports,
    config: { appUrl: 'http://test', deployment: 'test' },
    authenticate: async () => null,
    authHandler: async (req) =>
      Response.json({ type: req.headers.get('content-type'), body: await req.text() }),
  }))
  const post = (body: BodyInit) =>
    app.fetch(
      new Request('http://test/api/auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit),
    )
  expect(await (await post('{"a":1}')).json()).toEqual({
    type: 'application/json',
    body: '{"a":1}',
  })
  const { body, read } = pieces(16 * 1024 * 1024)
  expect((await post(body)).status).toBe(413)
  expect(read.bytes).toBeLessThan(MAX_JSON_BYTES + 256 * 1024)
})

it('stops reading an asset at the upload limit, and takes one of exactly that size', async () => {
  const h = await harness()
  const user = await h.member()
  await h.collection('lib')
  const put = (hash: string, body: BodyInit) =>
    h.app.fetch(
      new Request(`http://test/api/collections/org/lib/assets/${hash}`, {
        method: 'PUT',
        headers: { 'x-test-user': user },
        body,
        duplex: 'half',
      } as RequestInit),
    )
  const { body, read } = pieces(SMALL_UPLOAD_BYTES * 2)
  expect((await put(sha('x'), body)).status).toBe(413)
  expect(read.bytes).toBeLessThan(SMALL_UPLOAD_BYTES + 256 * 1024)

  const largest = new Uint8Array(SMALL_UPLOAD_BYTES).fill(7)
  const form = new FormData()
  form.set('asset', new File([largest], 'a.bin', { type: 'application/octet-stream' }))
  expect((await put(sha(largest), form)).status).toBe(201)
  expect((await put(sha('x'), new FormData())).status).toBe(400)
})
