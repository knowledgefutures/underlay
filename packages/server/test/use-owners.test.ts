import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import * as schema from '../src/db/schema.js'
import { cleanup, harness } from './harness.js'

afterAll(cleanup)

async function json(res: Response) {
  return (await res.json()) as any
}

/**
 * Org `org` (id org1): u1 its owner, u2 an admin, u3 an admin who makes a private use for the
 * org listing its private collection `b`. Org `other` (id org2), u3 its owner, with a private
 * collection `theirs`.
 */
async function world() {
  const h = await harness()
  const { db } = h.ports
  await h.member('u1')
  await h.collection('b')
  await db.insert(schema.collections).values({
    organizationId: 'org1',
    slug: 'pub',
    name: 'pub',
    public: true,
    privateSalt: '00',
  })
  await db.insert(schema.user).values([
    { id: 'u2', name: 'Ana', email: 'u2@example.org' },
    { id: 'u3', name: 'Sam', email: 'u3@example.org' },
  ])
  await db.insert(schema.organization).values({ id: 'org2', name: 'Other', slug: 'other' })
  await db.insert(schema.collections).values({
    organizationId: 'org2',
    slug: 'theirs',
    name: 'theirs',
    public: false,
    privateSalt: '00',
  })
  await db.insert(schema.member).values([
    { organizationId: 'org1', userId: 'u2', role: 'admin' },
    { organizationId: 'org1', userId: 'u3', role: 'admin' },
    { organizationId: 'org2', userId: 'u3', role: 'owner' },
  ])
  const declare = async (user: string, body: Record<string, unknown>) =>
    h.request('/api/uses', { method: 'POST', user, json: body })
  const use = await json(
    await declare('u3', {
      name: 'Review',
      public: false,
      org: 'org',
      collections: ['org/b'],
      webhookUrl: 'https://hooks.example.org/review',
    }),
  )
  const patch = (user: string, body: Record<string, unknown>) =>
    h.request(`/api/uses/${use.id}`, { method: 'PATCH', user, json: body })
  return { h, db, use, declare, patch }
}

describe('who owns a use', () => {
  it("lists only public collections and the org's own in an org's use", async () => {
    const { declare } = await world()
    // u3 can read other/theirs, but a use for org can't list it.
    const res = await declare('u3', { name: 'Bridge', org: 'org', collections: ['other/theirs'] })
    expect(res.status).toBe(422)
    expect((await json(res)).error).toContain('private to another organization')
    // As u3's own, it can.
    expect((await declare('u3', { name: 'Bridge', collections: ['other/theirs'] })).status).toBe(
      201,
    )
  })

  it('keeps acting as the org when its maker leaves', async () => {
    const { h, db, use, patch } = await world()
    await db.delete(schema.member).where(eq(schema.member.userId, 'u3'))
    // Still listed under the org's private collection; its admins manage it, webhook too.
    const listed = await json(await h.request('/api/collections/org/b/used-by', { user: 'u1' }))
    expect(listed.uses.map((u: any) => u.name)).toEqual(['Review'])
    const asAdmin = await json(await h.request(`/api/uses/${use.id}`, { user: 'u2' }))
    expect(asAdmin).toMatchObject({ canManage: true, madeBy: { name: 'Sam' } })
    expect(asAdmin.webhook.url).toBe('https://hooks.example.org/review')
    expect((await patch('u2', { webhookUrl: 'https://hooks.example.org/ours' })).status).toBe(200)
    // Its maker, gone from the org, no longer sees or manages it.
    expect((await h.request(`/api/uses/${use.id}`, { user: 'u3' })).status).toBe(404)
    expect((await patch('u3', { name: 'Mine' })).status).toBe(404)
  })

  it('hands a use on only to an owner that can read what it lists, with a new secret', async () => {
    const { h, db, declare, patch, use } = await world()
    await db.insert(schema.member).values({ organizationId: 'org2', userId: 'u1', role: 'admin' })
    // org → other: other can't read org/b.
    let res = await patch('u1', { org: 'other' })
    expect(res.status).toBe(422)
    expect((await json(res)).error).toContain('org/b')
    // Listing only the public one, it can go, and its webhook gets a new secret.
    await h.ports.db.insert(schema.useDeliveries).values({
      useId: use.id,
      event: 'ping',
      payload: { event: 'ping' },
    })
    res = await patch('u1', { org: 'other', collections: ['org/pub'] })
    expect(res.status).toBe(200)
    const moved = await json(res)
    expect(moved.org.slug).toBe('other')
    expect(moved.webhookSecret).toMatch(/^ulwhsec_/)
    // Its old delivery log was the old owner's.
    expect(await db.select().from(schema.useDeliveries)).toEqual([])
    // Only the person who declared it makes it theirs alone.
    expect((await patch('u1', { org: null })).status).toBe(403)
    expect((await patch('u3', { org: null })).status).toBe(200)

    // A person's use of another org's private collection can't go to an org.
    const own = await json(await declare('u3', { name: 'Mine', collections: ['other/theirs'] }))
    res = await h.request(`/api/uses/${own.id}`, {
      method: 'PATCH',
      user: 'u3',
      json: { org: 'org' },
    })
    expect(res.status).toBe(422)
  })

  it("keeps org uses, and deletes personal ones, when the maker's account goes", async () => {
    const { h, db, use, declare } = await world()
    const mine = await json(await declare('u3', { name: 'Mine', collections: ['org/pub'] }))
    // u3 is org2's only owner: someone else takes it on first (accounts.ts).
    await db.insert(schema.member).values({ organizationId: 'org2', userId: 'u1', role: 'owner' })
    const res = await h.request('/api/accounts/me', {
      method: 'DELETE',
      user: 'u3',
      json: { confirmEmail: 'u3@example.org' },
    })
    expect(res.status).toBe(200)
    const left = (await db.select().from(schema.uses)).map((u) => u.id)
    expect(left).toEqual([use.id])
    expect(left).not.toContain(mine.id)
    const ours = (await json(await h.request('/api/accounts/org/uses', { user: 'u1' }))).uses
    expect(ours[0]).toMatchObject({ canManage: true, madeBy: { name: 'A former member' } })
  })
})
