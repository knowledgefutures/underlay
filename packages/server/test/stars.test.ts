import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import * as schema from '../src/db/schema.js'
import { cleanup, harness } from './harness.js'

afterAll(cleanup)

async function json(res: Response) {
  return (await res.json()) as any
}

describe('stars', () => {
  it('keeps a private list of starred collections and uses', async () => {
    const h = await harness()
    const { db } = h.ports
    await h.member('u1')
    const pub = await h.collection('pub')
    await h.collection('priv')
    await db
      .update(schema.collections)
      .set({ public: true })
      .where(eq(schema.collections.id, pub.id))
    await db.insert(schema.user).values({ id: 'u4', name: 'Kim', email: 'u4@example.org' })
    const use = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u1',
        json: { name: 'Atlas', collections: ['org/pub'] },
      }),
    )
    const star = (user: string, path: string, method = 'PUT') => h.request(path, { method, user })

    // Only what you can see; signed in.
    expect((await star('u4', '/api/collections/org/priv/star')).status).toBe(404)
    expect((await h.request('/api/collections/org/pub/star', { method: 'PUT' })).status).toBe(401)
    expect((await star('u4', '/api/collections/org/pub/star')).status).toBe(200)
    expect((await star('u4', '/api/collections/org/pub/star')).status).toBe(200)
    expect((await star('u4', `/api/uses/${use.id}/star`)).status).toBe(200)
    expect((await star('u4', '/api/uses/nope/star')).status).toBe(404)

    let mine = await json(await h.request('/api/stars', { user: 'u4' }))
    expect(mine.collections.map((c: any) => `${c.owner}/${c.slug}`)).toEqual(['org/pub'])
    expect(mine.uses.map((u: any) => u.name)).toEqual(['Atlas'])
    expect((await json(await h.request('/api/collections/org/pub', { user: 'u4' }))).starred).toBe(
      true,
    )
    expect((await json(await h.request(`/api/uses/${use.id}`, { user: 'u4' }))).starred).toBe(true)
    // Nobody else sees it.
    expect((await json(await h.request('/api/collections/org/pub', { user: 'u1' }))).starred).toBe(
      false,
    )
    expect((await json(await h.request('/api/stars', { user: 'u1' }))).collections).toEqual([])

    // Made private, it drops out of the list; unstarred, it's gone.
    await db
      .update(schema.collections)
      .set({ public: false })
      .where(eq(schema.collections.id, pub.id))
    expect((await json(await h.request('/api/stars', { user: 'u4' }))).collections).toEqual([])
    expect((await star('u4', `/api/uses/${use.id}/star`, 'DELETE')).status).toBe(200)
    mine = await json(await h.request('/api/stars', { user: 'u4' }))
    expect(mine.uses).toEqual([])
  })

  it('drops stars on what is deleted', async () => {
    const h = await harness()
    const { db } = h.ports
    await h.member('u1')
    await h.collection('pub')
    const use = await json(
      await h.request('/api/uses', {
        method: 'POST',
        user: 'u1',
        json: { name: 'Atlas', collections: ['org/pub'] },
      }),
    )
    await h.request('/api/collections/org/pub/star', { method: 'PUT', user: 'u1' })
    await h.request(`/api/uses/${use.id}/star`, { method: 'PUT', user: 'u1' })
    expect(await db.select().from(schema.stars)).toHaveLength(2)
    await h.request(`/api/uses/${use.id}`, { method: 'DELETE', user: 'u1' })
    expect((await db.select().from(schema.stars)).map((s) => s.kind)).toEqual(['collection'])
    expect(
      (await h.request('/api/collections/org/pub', { method: 'DELETE', user: 'u1' })).status,
    ).toBe(200)
    expect(await db.select().from(schema.stars)).toEqual([])
  })
})
