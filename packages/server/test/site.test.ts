import { afterAll, describe, expect, it } from 'vitest'

import { createApp, type RenderPage } from '../src/app.js'
import { cleanup, harness } from './harness.js'
import { setup } from './kf-app.js'

afterAll(cleanup)

describe('changes made with a session', () => {
  async function post(headers: Record<string, string>, method = 'POST') {
    const h = await harness()
    const user = await h.member()
    await h.collection('c')
    const path = method === 'GET' ? '/api/collections/org/c' : '/api/accounts/org/members'
    const res = await h.request(path, {
      method,
      user,
      headers: { 'content-type': 'text/plain', ...headers },
      ...(method === 'GET' ? {} : { body: '{"email":"new@example.org","role":"member"}' }),
    })
    return res.status
  }

  it("are taken from the site's own pages", async () => {
    expect(await post({ origin: 'http://test', 'sec-fetch-site': 'same-origin' })).toBe(202)
    // A development server passes on requests from its own origin.
    expect(await post({ origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin' })).toBe(
      202,
    )
    expect(await post({ origin: 'http://test' })).toBe(202)
    // Not a browser.
    expect(await post({})).toBe(202)
  })

  it('are refused from any other', async () => {
    const origin = 'http://other.test'
    expect(await post({ origin, 'sec-fetch-site': 'same-site' })).toBe(403)
    expect(await post({ origin, 'sec-fetch-site': 'cross-site' })).toBe(403)
    expect(await post({ 'sec-fetch-site': 'same-site' })).toBe(403)
    expect(await post({ origin })).toBe(403)
    expect(await post({ origin: 'null' })).toBe(403)
  })

  it('leave reads and keys alone', async () => {
    expect(await post({ origin: 'http://other.test', 'sec-fetch-site': 'same-site' }, 'GET')).toBe(
      200,
    )
    const { h } = await setup()
    const user = await h.member()
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: async () => ({ userId: user, scope: 'admin', collectionIds: null }),
    }))
    const res = await app.fetch(
      new Request('http://test/api/accounts/org/members', {
        method: 'POST',
        headers: { origin: 'http://other.test', 'sec-fetch-site': 'cross-site' },
        body: '{"email":"new@example.org","role":"member"}',
      }),
    )
    expect(res.status).toBe(202)
  })
})

describe('response headers', () => {
  it('are set on pages and the API, and leave stricter ones', async () => {
    const h = await harness()
    let appUrl = 'https://test'
    const renderPage: RenderPage = async (req) =>
      new Response('<p>page</p>', {
        headers: {
          'content-type': 'text/html',
          ...(req.url.endsWith('/strict') ? { 'referrer-policy': 'no-referrer' } : {}),
        },
      })
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl, deployment: 'test' },
      authenticate: async () => null,
      renderPage,
    }))
    const headers = async (path: string) =>
      (await app.fetch(new Request(`http://test${path}`))).headers
    for (const path of ['/explore', '/api/health', '/api/nothing']) {
      const got = await headers(path)
      expect(got.get('x-content-type-options')).toBe('nosniff')
      expect(got.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
      expect(got.get('content-security-policy')).toBe("frame-ancestors 'self'")
      expect(got.get('strict-transport-security')).toBe('max-age=15552000')
    }
    expect((await headers('/docs/strict')).get('referrer-policy')).toBe('no-referrer')
    appUrl = 'http://localhost:4200'
    expect((await headers('/api/health')).has('strict-transport-security')).toBe(false)
  })
})

describe('placements', () => {
  it('are for members, not for a key made for one collection', async () => {
    const { h, call } = await setup()
    const user = await h.member()
    const c = await h.collection('c')
    const path = '/api/collections/org/c/placements'
    expect((await call(path, { user })).status).toBe(200)
    expect((await call(path, { user, key: 'read' })).status).toBe(200)
    expect((await call(path, { user, key: `scoped-write:${c.id}` })).status).toBe(403)
  })
})
