import { afterAll, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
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
