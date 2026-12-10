import { createHmac } from 'node:crypto'

import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import * as schema from '../src/db/schema.js'
import { cleanup, harness, outboundCalls, respondOutbound } from './harness.js'

afterAll(cleanup)

const Author = { type: 'object', properties: { name: { type: 'string' } } }

async function json(res: Response) {
  return (await res.json()) as any
}

/** Org `org` (u1 its owner) with collections `a` (public) and `b` (private); u4 in no org. */
async function world() {
  const h = await harness()
  const { db } = h.ports
  await h.member('u1')
  const a = await h.collection('a')
  await h.collection('b')
  await db.update(schema.collections).set({ public: true }).where(eq(schema.collections.id, a.id))
  await db.insert(schema.user).values({ id: 'u4', name: 'Kim', email: 'u4@example.org' })
  const push = async (slug: string, body: Record<string, unknown>, records = true) => {
    const base = `/api/collections/org/${slug}`
    const sid = (
      await json(await h.request(`${base}/push`, { method: 'POST', user: 'u1', json: body }))
    ).session_id
    if (records)
      await h.request(`${base}/push/${sid}/records`, {
        method: 'POST',
        user: 'u1',
        ndjson: [{ id: String(Math.random()), type: 'Author', data: { name: 'A' } }],
      })
    const res = await h.request(`${base}/push/${sid}/commit`, { method: 'POST', user: 'u1' })
    expect(res.status).toBe(201)
  }
  const sent = () =>
    outboundCalls
      .filter((c) => c.url.startsWith('https://hooks.example.org/'))
      .map((c) => ({ url: c.url, body: JSON.parse(String(c.init.body)), init: c.init }))
  return { h, db, push, sent }
}

describe('webhooks on uses', () => {
  it('sends one signed delivery per version of a kind the use asked for', async () => {
    const { h, push, sent } = await world()
    // Two uses of `a`: one wants major and minor, the other nothing.
    let res = await h.request('/api/uses', {
      method: 'POST',
      user: 'u4',
      json: {
        name: 'Site',
        collections: [{ collection: 'org/a', major: true, minor: true }],
        webhookUrl: 'https://hooks.example.org/site',
      },
    })
    expect(res.status).toBe(201)
    const site = await json(res)
    expect(site.webhookSecret).toMatch(/^ulwhsec_/)
    expect(site.webhook).toMatchObject({ url: 'https://hooks.example.org/site', enabled: true })
    // The secret is shown only that once.
    const again = await json(await h.request(`/api/uses/${site.id}`, { user: 'u4' }))
    expect(again).not.toHaveProperty('webhookSecret')
    expect(JSON.stringify(again)).not.toContain('ulwhsec_')
    // Others don't see the webhook at all.
    expect(await json(await h.request(`/api/uses/${site.id}`))).not.toHaveProperty('webhook')
    await h.request('/api/uses', {
      method: 'POST',
      user: 'u4',
      json: {
        name: 'Quiet',
        collections: ['org/a'],
        webhookUrl: 'https://hooks.example.org/quiet',
      },
    })

    outboundCalls.length = 0
    respondOutbound(() => new Response('ok'))
    await push('a', { schemas: { Author } })
    await h.drain()
    expect(sent().map((s) => s.url)).toEqual(['https://hooks.example.org/site'])
    const [call] = sent()
    const headers = call!.init.headers as Record<string, string>
    expect(headers['x-underlay-signature']).toBe(
      `sha256=${createHmac('sha256', site.webhookSecret).update(String(call!.init.body)).digest('hex')}`,
    )
    expect(call!.body).toMatchObject({
      event: 'version.created',
      use: { id: site.id, name: 'Site' },
      collection: { owner: 'org', slug: 'a' },
      version: { semver: 'v1.0.0' },
      bumpType: 'major',
    })

    // A patch version (metadata only) isn't one it asked for.
    outboundCalls.length = 0
    await push('a', { base: 'v1.0.0', metadata_patch: { title: 'x' } }, false)
    await h.drain()
    expect(sent()).toEqual([])

    const deliveries = (
      await json(await h.request(`/api/uses/${site.id}/deliveries`, { user: 'u4' }))
    ).deliveries
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({
      collection: 'org/a',
      status: 'success',
      semver: 'v1.0.0',
    })
    expect((await h.request(`/api/uses/${site.id}/deliveries`, { user: 'u1' })).status).toBe(403)
  })

  it("stops for a private collection when the manager can't read it any more", async () => {
    const { h, db, push, sent } = await world()
    await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u4', role: 'member' })
    const use = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u4',
        json: {
          name: 'Filter',
          collections: [{ collection: 'org/b', major: true, minor: true, patch: true }],
          webhookUrl: 'https://hooks.example.org/filter',
        },
      }),
    )
    expect(use.id).toBeTruthy()
    outboundCalls.length = 0
    await push('b', { schemas: { Author } })
    await h.drain()
    expect(sent()).toHaveLength(1)

    await db.delete(schema.member).where(eq(schema.member.userId, 'u4'))
    outboundCalls.length = 0
    await push('b', { base: 'v1.0.0', schemas: { Author: { ...Author, required: ['name'] } } })
    await h.drain()
    expect(sent()).toEqual([])
  })

  it('retries failures, rotates its secret, sends a test, and can be turned off', async () => {
    const { h, push, sent } = await world()
    const use = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u4',
        json: {
          name: 'Site',
          collections: [{ collection: 'org/a', major: true, minor: true, patch: true }],
          webhookUrl: 'https://hooks.example.org/site',
        },
      }),
    )
    outboundCalls.length = 0
    let fail = true
    respondOutbound(() => (fail ? new Response('no', { status: 503 }) : new Response('ok')))
    await push('a', { schemas: { Author } })
    await h.drain()
    let d = (await json(await h.request(`/api/uses/${use.id}/deliveries`, { user: 'u4' })))
      .deliveries[0]
    expect(d).toMatchObject({ status: 'failed', attempts: 1, responseCode: 503 })
    fail = false
    await h.ports.db.update(schema.jobs).set({ runAt: new Date(0) })
    await h.drain()
    d = (await json(await h.request(`/api/uses/${use.id}/deliveries`, { user: 'u4' })))
      .deliveries[0]
    expect(d).toMatchObject({ status: 'success', attempts: 2 })

    // Rotate: the next delivery is signed with the new secret.
    const { webhookSecret } = await json(
      await h.request(`/api/uses/${use.id}/webhook/secret`, { method: 'POST', user: 'u4' }),
    )
    expect(webhookSecret).not.toBe(use.webhookSecret)
    outboundCalls.length = 0
    expect(
      (await h.request(`/api/uses/${use.id}/webhook/test`, { method: 'POST', user: 'u4' })).status,
    ).toBe(200)
    await h.drain()
    const [ping] = sent()
    expect(ping!.body).toMatchObject({ event: 'ping', use: { id: use.id }, test: true })
    expect((ping!.init.headers as Record<string, string>)['x-underlay-signature']).toBe(
      `sha256=${createHmac('sha256', webhookSecret).update(String(ping!.init.body)).digest('hex')}`,
    )

    // Turned off, nothing is sent; removed, the secret goes too.
    await h.request(`/api/uses/${use.id}`, {
      method: 'PATCH',
      user: 'u4',
      json: { webhookEnabled: false },
    })
    outboundCalls.length = 0
    await push('a', { base: 'v1.0.0', schemas: { Author: { ...Author, required: ['name'] } } })
    await h.drain()
    expect(sent()).toEqual([])
    const off = await json(
      await h.request(`/api/uses/${use.id}`, {
        method: 'PATCH',
        user: 'u4',
        json: { webhookUrl: null },
      }),
    )
    expect(off.webhook).toBe(null)
    // A URL set again gets a fresh secret, shown once.
    const on = await json(
      await h.request(`/api/uses/${use.id}`, {
        method: 'PATCH',
        user: 'u4',
        json: { webhookUrl: 'https://hooks.example.org/two' },
      }),
    )
    expect(on.webhookSecret).toMatch(/^ulwhsec_/)
    expect(on.webhookSecret).not.toBe(webhookSecret)
  })

  it('refuses private and local webhook URLs', async () => {
    const { h } = await world()
    const res = await h.request('/api/uses', {
      method: 'POST',
      user: 'u4',
      json: { name: 'X', collections: ['org/a'], webhookUrl: 'https://10.0.0.1/hook' },
    })
    expect(res.status).toBe(422)
  })

  it("keeps a private collection's news from an org admin who can't read it", async () => {
    const { h, db, push, sent } = await world()
    // u1 (owner of org, admin of other) makes a use for other listing org's private `b`;
    // u4 is an admin of other only.
    await db.insert(schema.organization).values({ id: 'org2', name: 'Other', slug: 'other' })
    await db.insert(schema.member).values([
      { organizationId: 'org2', userId: 'u1', role: 'admin' },
      { organizationId: 'org2', userId: 'u4', role: 'admin' },
    ])
    const use = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u1',
        json: {
          name: 'Bridge',
          org: 'other',
          collections: [{ collection: 'org/b', major: true, minor: true, patch: true }],
          webhookUrl: 'https://hooks.example.org/bridge',
        },
      }),
    )
    await push('b', { schemas: { Author } })
    await h.drain()

    // The admin sees the delivery, unnamed.
    const asAdmin = await json(await h.request(`/api/uses/${use.id}`, { user: 'u4' }))
    expect(asAdmin).toMatchObject({ canManage: true, isManager: false })
    const [d] = (await json(await h.request(`/api/uses/${use.id}/deliveries`, { user: 'u4' })))
      .deliveries
    expect(d).toMatchObject({ collection: null, private: true, semver: null })
    const mine = (await json(await h.request(`/api/uses/${use.id}/deliveries`, { user: 'u1' })))
      .deliveries[0]
    expect(mine).toMatchObject({ collection: 'org/b', private: false, semver: 'v1.0.0' })

    // They can't send it elsewhere or learn its secret.
    let res = await h.request(`/api/uses/${use.id}`, {
      method: 'PATCH',
      user: 'u4',
      json: { webhookUrl: 'https://evil.example.net/x' },
    })
    expect(res.status).toBe(403)
    res = await h.request(`/api/uses/${use.id}/webhook/secret`, { method: 'POST', user: 'u4' })
    expect(res.status).toBe(403)
    // Sending the URL it already has (the form sends every field) is no change.
    res = await h.request(`/api/uses/${use.id}`, {
      method: 'PATCH',
      user: 'u4',
      json: { name: 'Bridge two', webhookUrl: 'https://hooks.example.org/bridge' },
    })
    expect(res.status).toBe(200)

    // When the manager loses access, a retry isn't sent.
    await db.delete(schema.member).where(eq(schema.member.organizationId, 'org1'))
    outboundCalls.length = 0
    await h.request(`/api/uses/${use.id}/deliveries/${d.id}/retry`, { method: 'POST', user: 'u4' })
    await h.drain()
    expect(sent()).toEqual([])

    // They may still pause or remove it.
    res = await h.request(`/api/uses/${use.id}`, {
      method: 'PATCH',
      user: 'u4',
      json: { webhookUrl: null },
    })
    expect(res.status).toBe(200)
  })
})
