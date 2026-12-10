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

  it('sends the counts its owner sees, and nothing another org keeps private', async () => {
    const { h, db, push, sent } = await world()
    // u1's org use of org's `a` and `b`; u4's own use of the public `a`.
    const mk = (user: string, body: Record<string, unknown>) =>
      h.request('/api/uses', { method: 'POST', user, json: body }).then(json)
    await mk('u1', {
      name: 'Ours',
      org: 'org',
      collections: [
        { collection: 'org/a', minor: true },
        { collection: 'org/b', minor: true },
      ],
      webhookUrl: 'https://hooks.example.org/ours',
    })
    await mk('u4', {
      name: 'Theirs',
      collections: [{ collection: 'org/a', minor: true }],
      webhookUrl: 'https://hooks.example.org/theirs',
    })
    await push('a', { schemas: { Author } })
    await h.drain()
    outboundCalls.length = 0
    await push('a', { base: 'v1.0.0' })
    // Say part of the version is withheld from the public (an older version's private set).
    await db.update(schema.versions).set({ publicRecordCount: 0 })
    await h.drain()
    const counts = Object.fromEntries(
      sent().map((s) => [s.body.use.name, s.body.version.recordCount]),
    )
    expect(counts).toEqual({ Ours: 2, Theirs: 0 })
  })

  it('limits test pings, and a Retry replaces a scheduled one', async () => {
    const { h, push, sent } = await world()
    const use = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u4',
        json: {
          name: 'Site',
          collections: [{ collection: 'org/a', major: true, minor: true }],
          webhookUrl: 'https://hooks.example.org/site',
        },
      }),
    )
    const ping = () => h.request(`/api/uses/${use.id}/webhook/test`, { method: 'POST', user: 'u4' })
    for (let i = 0; i < 10; i++) expect((await ping()).status).toBe(200)
    expect((await ping()).status).toBe(429)

    // A failed delivery has a retry scheduled; Retry sends it now, once, and the scheduled
    // job then finds it delivered.
    respondOutbound(() => new Response('no', { status: 503 }))
    await push('a', { schemas: { Author } })
    await h.drain()
    const list = async () =>
      (await json(await h.request(`/api/uses/${use.id}/deliveries`, { user: 'u4' }))).deliveries
    const failed = (await list()).find((d: any) => d.event === 'version.created')
    expect(failed).toMatchObject({ status: 'failed', attempts: 1 })
    respondOutbound(() => new Response('ok'))
    outboundCalls.length = 0
    expect(
      (
        await h.request(`/api/uses/${use.id}/deliveries/${failed.id}/retry`, {
          method: 'POST',
          user: 'u4',
        })
      ).status,
    ).toBe(200)
    await h.ports.db.update(schema.jobs).set({ runAt: new Date(0) })
    await h.drain()
    expect(sent().filter((s) => s.body.event === 'version.created')).toHaveLength(1)
  })
})
