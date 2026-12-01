import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import * as schema from '../src/db/schema.js'
import { cleanup, harness } from './harness.js'

afterAll(cleanup)

async function json(res: Response) {
  return (await res.json()) as any
}

/**
 * Org `org`: u1 its owner, u2 an admin, u3 a member who makes a private use for the org
 * listing its private collection `b`.
 */
async function world() {
  const h = await harness()
  const { db } = h.ports
  await h.member('u1')
  await h.collection('b')
  await db.insert(schema.user).values([
    { id: 'u2', name: 'Ana', email: 'u2@example.org' },
    { id: 'u3', name: 'Sam', email: 'u3@example.org' },
  ])
  await db.insert(schema.member).values([
    { organizationId: 'org1', userId: 'u2', role: 'admin' },
    { organizationId: 'org1', userId: 'u3', role: 'admin' },
  ])
  const use = await json(
    await h.request('/api/uses', {
      method: 'POST',
      user: 'u3',
      json: { name: 'Review', public: false, org: 'org', collections: ['org/b'] },
    }),
  )
  // u3 makes it as an admin, then is a plain member.
  await db.update(schema.member).set({ role: 'member' }).where(eq(schema.member.userId, 'u3'))
  const claim = (user: string) => h.request(`/api/uses/${use.id}/claim`, { method: 'POST', user })
  const listed = async () =>
    (await json(await h.request('/api/collections/org/b/used-by', { user: 'u1' }))).uses.map(
      (u: any) => u.name,
    )
  return { h, db, use, claim, listed }
}

describe('taking over a use', () => {
  it('flags a use whose maker left the org, and an admin takes it over', async () => {
    const { h, db, use, claim, listed } = await world()
    expect(await listed()).toEqual(['Review'])
    // While its maker is a member, nobody takes it over.
    expect((await claim('u1')).status).toBe(409)

    await db.delete(schema.member).where(eq(schema.member.userId, 'u3'))
    // It follows its manager's access, so the private collection no longer lists it.
    expect(await listed()).toEqual([])
    // The maker can't see or manage it any more; the org's admins see it flagged.
    expect((await h.request(`/api/uses/${use.id}`, { user: 'u3' })).status).toBe(404)
    const ours = (await json(await h.request('/api/accounts/org/uses', { user: 'u2' }))).uses
    expect(ours[0]).toMatchObject({ name: 'Review', needsClaim: true, canManage: true })

    // A member who isn't an admin can't take it over; an admin can, once.
    await db.insert(schema.user).values({ id: 'u5', name: 'Lee', email: 'u5@example.org' })
    await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u5', role: 'member' })
    expect((await claim('u5')).status).toBe(403)
    const res = await claim('u2')
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({
      needsClaim: false,
      madeBy: { name: 'Sam' },
      managedBy: { name: 'Ana' },
    })
    expect((await claim('u1')).status).toBe(409)
    expect(await listed()).toEqual(['Review'])
  })

  it("keeps org uses, and deletes personal ones, when the maker's account goes", async () => {
    const { h, db, use } = await world()
    await db.insert(schema.collections).values({
      organizationId: 'org1',
      slug: 'pub',
      name: 'pub',
      public: true,
      privateSalt: '00',
    })
    const mine = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u3',
        json: { name: 'Mine', collections: ['org/pub'] },
      }),
    )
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
    expect(ours[0]).toMatchObject({ needsClaim: true, madeBy: { name: 'A former member' } })
  })
})
