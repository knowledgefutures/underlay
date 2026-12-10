import { memoryStore } from '@underlay/protocol'
import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import * as schema from '../src/db/schema.js'
import { socialImageOf } from '../src/uses/social-image.js'
import { MAX_USES_PER_PERSON } from '../src/uses/uses.js'
import { cleanup, harness, outboundCalls, respondOutbound } from './harness.js'

afterAll(cleanup)

async function json(res: Response) {
  return (await res.json()) as any
}

/**
 * Org `org` (u1 its owner) with a public collection `pub` and a private one `priv`; org
 * `other` (u2 its owner, u3 a member) with a public collection `theirs`; u4 in no org.
 */
async function world() {
  const h = await harness()
  const { db } = h.ports
  await h.member('u1')
  const pub = await h.collection('pub')
  const priv = await h.collection('priv')
  await db.update(schema.collections).set({ public: true }).where(eq(schema.collections.id, pub.id))
  await db.insert(schema.user).values([
    { id: 'u2', name: 'Ana Ruiz', email: 'u2@example.org' },
    { id: 'u3', name: 'Sam Okafor', email: 'u3@example.org' },
    { id: 'u4', name: 'Kim Lee', email: 'u4@example.org' },
  ])
  await db.insert(schema.organization).values({ id: 'org2', name: 'Other Lab', slug: 'other' })
  await db.insert(schema.member).values([
    { organizationId: 'org2', userId: 'u2', role: 'owner' },
    { organizationId: 'org2', userId: 'u3', role: 'member' },
  ])
  const [theirs] = await db
    .insert(schema.collections)
    .values({
      organizationId: 'org2',
      slug: 'theirs',
      name: 'Theirs',
      public: true,
      privateSalt: '00',
    })
    .returning()
  const declare = async (user: string, body: Record<string, unknown>) =>
    h.request('/api/uses', { method: 'POST', user, json: body })
  return { h, db, pub, priv, theirs: theirs!, declare }
}

describe('uses', () => {
  it('declares a use and lists it under the collections it uses', async () => {
    const { h, declare } = await world()
    let res = await declare('u4', {
      name: 'Tidal Field Guide',
      description: 'A field guide',
      link: 'https://books.example.org/guide',
      collections: [{ collection: 'org/pub', major: true }, 'other/theirs'],
    })
    expect(res.status).toBe(201)
    const use = await json(res)
    expect(use).toMatchObject({
      name: 'Tidal Field Guide',
      public: true,
      org: null,
      madeBy: { name: 'Kim Lee' },
      canManage: true,
    })
    expect(use.collections).toEqual([
      {
        owner: 'org',
        slug: 'pub',
        name: 'pub',
        public: true,
        major: true,
        minor: false,
        patch: false,
      },
      {
        owner: 'other',
        slug: 'theirs',
        name: 'Theirs',
        public: true,
        major: false,
        minor: false,
        patch: false,
      },
    ])

    // Anyone sees it on each collection's Used by and the orgs' pages, without the flags.
    const listed = await json(await h.request('/api/collections/org/pub/used-by'))
    expect(listed.uses.map((u: any) => u.name)).toEqual(['Tidal Field Guide'])
    expect(listed.uses[0].canManage).toBe(false)
    expect(listed.uses[0].collections[0]).not.toHaveProperty('major')
    expect((await json(await h.request('/api/accounts/other/used-by'))).uses).toHaveLength(1)
    expect((await json(await h.request('/api/collections/org/pub'))).usedBy).toBe(1)

    // Its page, and My uses.
    expect((await json(await h.request(`/api/uses/${use.id}`))).name).toBe('Tidal Field Guide')
    expect((await json(await h.request('/api/uses', { user: 'u4' }))).uses).toHaveLength(1)
    expect((await h.request('/api/uses')).status).toBe(401)
  })

  it('lists only collections the maker can read, and hides private ones from others', async () => {
    const { h, declare } = await world()
    // Unknown and private read the same to someone outside the org.
    for (const name of ['org/priv', 'org/nope']) {
      const res = await declare('u4', { name: 'X', collections: [name] })
      expect(res.status).toBe(422)
      expect((await json(res)).error).toBe(`No collection ${name} that you can read`)
    }
    expect((await declare('u4', { name: 'X', collections: [] })).status).toBe(422)
    expect((await declare('u4', { name: '', collections: ['org/pub'] })).status).toBe(422)
    expect(
      (await declare('u4', { name: 'X', link: 'javascript:alert(1)', collections: ['org/pub'] }))
        .status,
    ).toBe(422)

    // A member may list the private one; a public use shows it to outsiders as private.
    const res = await declare('u1', {
      name: 'Public filter',
      collections: ['org/priv', 'org/pub'],
    })
    expect(res.status).toBe(201)
    const anon = await json(await h.request('/api/accounts/org/used-by'))
    expect(anon.uses).toHaveLength(1)
    // The named ones first, the private one after, so its place says nothing about its name.
    expect(anon.uses[0].collections).toEqual([
      { owner: 'org', slug: 'pub', name: 'pub', public: true },
      { owner: null, slug: null, name: null, public: false },
    ])
    const member = await json(await h.request('/api/accounts/org/used-by', { user: 'u1' }))
    expect(member.uses[0].collections.map((c: any) => c.slug)).toEqual(['priv', 'pub'])

    // A public one built only on the private collection is on the org's page too, as a count;
    // a private one isn't.
    await declare('u1', { name: 'Built on private', collections: ['org/priv'] })
    await declare('u1', { name: 'Internal', public: false, collections: ['org/priv'] })
    const outside = (await json(await h.request('/api/accounts/org/used-by'))).uses
    expect(outside.map((u: any) => u.name)).toEqual(['Built on private', 'Public filter'])
    expect(outside[0].collections).toEqual([{ owner: null, slug: null, name: null, public: false }])
    expect(JSON.stringify(outside)).not.toContain('priv"')
    expect(
      (await json(await h.request('/api/accounts/org/used-by', { user: 'u1' }))).uses,
    ).toHaveLength(3)
  })

  it("lets an org hide a third party's use from its page, and only display changes", async () => {
    const { h, db, declare } = await world()
    await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u3', role: 'member' })
    const theirs = await json(
      await declare('u4', { name: 'Spammy', collections: ['org/pub', 'other/theirs'] }),
    )
    const own = await json(
      await declare('u1', { name: 'Ours', org: 'org', collections: ['org/pub'] }),
    )
    await h.request('/api/accounts/org/pinned-uses', {
      method: 'PUT',
      user: 'u1',
      json: { pinned: [theirs.id, own.id] },
    })
    const hide = (user: string, id: string, method = 'PUT') =>
      h.request(`/api/accounts/org/hidden-uses/${id}`, { method, user })
    // Owners and admins only, and never the org's own uses.
    expect((await hide('u3', theirs.id)).status).toBe(403)
    expect((await hide('u1', own.id)).status).toBe(422)
    // Nor a use that isn't built using its collections.
    const unrelated = await json(
      await declare('u2', { name: 'Else', collections: ['other/theirs'] }),
    )
    expect((await hide('u1', unrelated.id)).status).toBe(422)
    await h.request(`/api/uses/${unrelated.id}`, { method: 'DELETE', user: 'u2' })
    // The use page offers it to the org's admins.
    expect(
      (await json(await h.request(`/api/uses/${theirs.id}`, { user: 'u1' }))).hideableFrom,
    ).toEqual([{ slug: 'org', name: 'Org', hidden: false }])
    expect(
      await json(await h.request(`/api/uses/${theirs.id}`, { user: 'u3' })),
    ).not.toHaveProperty('hideableFrom')
    expect((await hide('u1', theirs.id)).status).toBe(200)

    const names = async (path: string, user?: string) =>
      (await json(await h.request(path, user ? { user } : {}))).uses.map((u: any) =>
        u.hidden ? `${u.name} (hidden)` : u.name,
      )
    // Gone for visitors from the org's page and its collection, and unpinned.
    expect(await names('/api/accounts/org/used-by')).toEqual(['Ours'])
    expect(await names('/api/collections/org/pub/used-by')).toEqual(['Ours'])
    expect((await json(await h.request('/api/collections/org/pub'))).usedBy).toBe(1)
    expect((await json(await h.request('/api/accounts/org/used-by'))).pinned).toEqual([own.id])
    expect(
      (
        await h.request('/api/accounts/org/pinned-uses', {
          method: 'PUT',
          user: 'u1',
          json: { pinned: [theirs.id] },
        })
      ).status,
    ).toBe(422)
    // Members see it, marked.
    expect(await names('/api/accounts/org/used-by', 'u3')).toEqual(['Ours', 'Spammy (hidden)'])
    // Elsewhere, and on its own page, nothing changes; its maker sees who hid it.
    expect(await names('/api/accounts/other/used-by')).toEqual(['Spammy'])
    const page = await json(await h.request(`/api/uses/${theirs.id}`, { user: 'u4' }))
    expect(page.collections.map((c: any) => c.slug)).toEqual(['pub', 'theirs'])
    expect(page.hiddenBy).toEqual([{ slug: 'org', name: 'Org' }])
    expect(await json(await h.request(`/api/uses/${theirs.id}`))).not.toHaveProperty('hiddenBy')

    expect((await hide('u1', theirs.id, 'DELETE')).status).toBe(200)
    expect(await names('/api/accounts/org/used-by')).toEqual(['Ours', 'Spammy'])
  })

  it('shows private uses only to their maker or the org they are for', async () => {
    const { h, declare } = await world()
    const mine = await json(
      await declare('u4', { name: 'Notebook', public: false, collections: ['org/pub'] }),
    )
    const ours = await json(
      await declare('u2', {
        name: 'Review tool',
        public: false,
        org: 'other',
        collections: ['org/pub', 'other/theirs'],
      }),
    )
    expect(ours.org).toMatchObject({ slug: 'other', name: 'Other Lab' })
    const names = async (user?: string) =>
      (
        await json(await h.request('/api/collections/org/pub/used-by', user ? { user } : {}))
      ).uses.map((u: any) => u.name)
    expect(await names()).toEqual([])
    expect(await names('u4')).toEqual(['Notebook'])
    expect(await names('u3')).toEqual(['Review tool'])
    expect((await h.request(`/api/uses/${mine.id}`, { user: 'u1' })).status).toBe(404)
    expect((await h.request(`/api/uses/${ours.id}`, { user: 'u3' })).status).toBe(200)

    // Our uses: the org's members see the org's.
    expect(
      (await json(await h.request('/api/accounts/other/uses', { user: 'u3' }))).uses,
    ).toHaveLength(1)
    expect((await h.request('/api/accounts/other/uses', { user: 'u4' })).status).toBe(404)
    // Only the org's admins (and the maker) may make one for it.
    expect(
      (await declare('u3', { name: 'Y', org: 'other', collections: ['org/pub'] })).status,
    ).toBe(403)
  })

  it("lets the org's owners and admins edit its use, and nobody else", async () => {
    const { h, db, declare } = await world()
    // u2 makes one for their org; u3 is a member there, not an admin.
    await db.update(schema.member).set({ role: 'admin' }).where(eq(schema.member.userId, 'u3'))
    const ours = await json(
      await declare('u3', { name: 'Atlas', org: 'other', collections: ['other/theirs'] }),
    )
    await db.update(schema.member).set({ role: 'member' }).where(eq(schema.member.userId, 'u3'))
    const patch = (user: string, body: Record<string, unknown>) =>
      h.request(`/api/uses/${ours.id}`, { method: 'PATCH', user, json: body })
    // The org's owner manages it; its maker, now a plain member, and others can't.
    expect((await patch('u2', { name: 'Shoreline Atlas' })).status).toBe(200)
    expect((await patch('u2', { description: 'A map' })).status).toBe(200)
    expect((await patch('u3', { name: 'Mine now' })).status).toBe(403)
    expect((await patch('u4', { name: 'Mine now' })).status).toBe(403)
    expect((await patch('u1', { name: 'Mine now' })).status).toBe(403)
    // Only the person who declared it may make it theirs alone.
    expect((await patch('u2', { org: null })).status).toBe(403)
    const got = await json(await h.request(`/api/uses/${ours.id}`))
    expect(got).toMatchObject({ name: 'Shoreline Atlas', description: 'A map' })

    // Collections and flags are replaced as given.
    const res = await patch('u2', { collections: [{ collection: 'org/pub', minor: true }] })
    expect((await json(res)).collections).toEqual([
      {
        owner: 'org',
        slug: 'pub',
        name: 'pub',
        public: true,
        major: false,
        minor: true,
        patch: false,
      },
    ])
    expect((await json(await h.request('/api/accounts/other/used-by'))).uses).toHaveLength(0)

    expect((await h.request(`/api/uses/${ours.id}`, { method: 'DELETE', user: 'u4' })).status).toBe(
      403,
    )
    expect((await h.request(`/api/uses/${ours.id}`, { method: 'DELETE', user: 'u2' })).status).toBe(
      200,
    )
    expect((await h.request(`/api/uses/${ours.id}`)).status).toBe(404)
  })

  it("drops a person's use from a private collection's Used by when they lose access", async () => {
    const { h, db, declare } = await world()
    await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u4', role: 'member' })
    await declare('u4', { name: 'Script', collections: ['org/priv', 'org/pub'] })
    const names = async (path: string) =>
      (await json(await h.request(path, { user: 'u1' }))).uses.map((u: any) => u.name)
    expect(await names('/api/collections/org/priv/used-by')).toEqual(['Script'])
    await db.delete(schema.member).where(eq(schema.member.userId, 'u4'))
    expect(await names('/api/collections/org/priv/used-by')).toEqual([])
    // Still listed where it uses a public collection.
    expect(await names('/api/collections/org/pub/used-by')).toEqual(['Script'])
  })

  it('lets a person drop a collection they can no longer read', async () => {
    const { h, db, declare } = await world()
    await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u4', role: 'member' })
    const use = await json(
      await declare('u4', { name: 'Script', collections: ['org/priv', 'org/pub'] }),
    )
    await db.delete(schema.member).where(eq(schema.member.userId, 'u4'))
    // Its page shows the lost one as private, last; sending the list without it drops it.
    const page = await json(await h.request(`/api/uses/${use.id}`, { user: 'u4' }))
    expect(page.collections.map((c: any) => c.slug)).toEqual(['pub', null])
    const res = await h.request(`/api/uses/${use.id}`, {
      method: 'PATCH',
      user: 'u4',
      json: { collections: ['org/pub'] },
    })
    expect(res.status).toBe(200)
    expect((await json(res)).collections.map((c: any) => c.slug)).toEqual(['pub'])
  })

  it("counts what a collection's Used by lists, for every viewer", async () => {
    const { h, db, declare } = await world()
    await db.insert(schema.member).values({ organizationId: 'org1', userId: 'u3', role: 'member' })
    const theirs = await json(await declare('u4', { name: 'Theirs', collections: ['org/pub'] }))
    await declare('u4', { name: 'Theirs, private', public: false, collections: ['org/pub'] })
    await declare('u1', { name: 'Ours', org: 'org', public: false, collections: ['org/priv'] })
    await declare('u1', { name: 'Mine', collections: ['org/priv', 'org/pub'] })
    await declare('u2', { name: 'Elsewhere', org: 'other', collections: ['org/pub'] })
    await h.request(`/api/accounts/org/hidden-uses/${theirs.id}`, { method: 'PUT', user: 'u1' })
    for (const user of [undefined, 'u1', 'u2', 'u3', 'u4'])
      for (const slug of ['pub', 'priv']) {
        const opts = user ? { user } : {}
        const list = await h.request(`/api/collections/org/${slug}/used-by`, opts)
        if (list.status === 404) continue
        const count = (await json(await h.request(`/api/collections/org/${slug}`, opts))).usedBy
        expect([user, slug, count]).toEqual([user, slug, (await json(list)).uses.length])
      }
  })

  it('caps how many uses one person declares', async () => {
    const { h, db, declare } = await world()
    for (let i = 0; i < MAX_USES_PER_PERSON; i += 5)
      await db.insert(schema.uses).values(
        [0, 1, 2, 3, 4].map((j) => ({
          id: `cap-${i + j}`,
          madeBy: 'u4',
          name: `Use ${i + j}`,
        })),
      )
    expect((await declare('u4', { name: 'One more', collections: ['org/pub'] })).status).toBe(422)
    expect((await declare('u2', { name: 'Fine', collections: ['org/pub'] })).status).toBe(201)
    expect((await h.request('/api/uses', { user: 'u4' })).status).toBe(200)
  })

  it("pins uses on the org's page, in order", async () => {
    const { h, declare } = await world()
    const a = await json(await declare('u4', { name: 'A', collections: ['org/pub'] }))
    const b = await json(await declare('u1', { name: 'B', org: 'org', collections: ['org/pub'] }))
    const elsewhere = await json(await declare('u2', { name: 'C', collections: ['other/theirs'] }))
    const pin = (user: string, pinned: unknown) =>
      h.request('/api/accounts/org/pinned-uses', { method: 'PUT', user, json: { pinned } })
    expect((await pin('u4', [a.id])).status).toBe(403)
    expect((await pin('u1', [elsewhere.id])).status).toBe(422)
    expect((await pin('u1', [a.id, a.id])).status).toBe(422)
    expect((await pin('u1', [b.id, a.id])).status).toBe(200)
    expect((await json(await h.request('/api/accounts/org/used-by'))).pinned).toEqual([b.id, a.id])
    // The overview asks for the pins alone, with the count.
    const overview = await json(await h.request('/api/accounts/org/used-by?only=pinned'))
    expect(overview.count).toBe(2)
    expect(overview.uses.map((u: any) => u.name)).toEqual(['B', 'A'])
    // A deleted one drops out.
    await h.request(`/api/uses/${a.id}`, { method: 'DELETE', user: 'u4' })
    expect((await json(await h.request('/api/accounts/org/used-by'))).pinned).toEqual([b.id])
  })
})

describe("a use's image", () => {
  it('reads og:image and twitter:image, relative or absolute', () => {
    expect(
      socialImageOf(
        `<head><meta content="/card.png" property="og:image"><meta name="twitter:image" content="https://x.org/t.png"></head>`,
        'https://site.example.org/a/b',
      ),
    ).toBe('https://site.example.org/card.png')
    expect(
      socialImageOf(
        `<meta name='twitter:image' content='https://x.org/t.png?a=1&amp;b=2'>`,
        'https://s.org',
      ),
    ).toBe('https://x.org/t.png?a=1&b=2')
    expect(
      socialImageOf(`<meta property="og:image" content="javascript:x">`, 'https://s.org'),
    ).toBe(null)
    expect(socialImageOf('<title>none</title>', 'https://s.org')).toBe(null)
  })

  it("copies the link's social image into the bucket, and an upload replaces it", async () => {
    const { h, declare } = await world()
    const assets = { store: memoryStore(), baseUrl: 'https://assets.test' }
    h.ports.publicAssets = assets
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    outboundCalls.length = 0
    respondOutbound((url) => {
      if (url === 'https://atlas.example.org/')
        return new Response(null, { status: 301, headers: { location: '/home' } })
      if (url === 'https://atlas.example.org/home')
        return new Response('<meta property="og:image" content="/card.png">', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      if (url === 'https://atlas.example.org/card.png')
        return new Response(png, { headers: { 'content-type': 'image/png' } })
      return new Response('no', { status: 404 })
    })
    const use = await json(
      await declare('u4', {
        name: 'Atlas',
        link: 'https://atlas.example.org/',
        collections: ['org/pub'],
      }),
    )
    await h.drain()
    let got = await json(await h.request(`/api/uses/${use.id}`))
    expect(got.imageSource).toBe('link')
    expect(got.imageUrl).toMatch(
      new RegExp(`^https://assets\\.test/avatars/use-${use.id}/link-[0-9a-f]{64}\\.png$`),
    )

    // An upload wins, and the copied image is deleted.
    const form = new FormData()
    form.append('file', new File([png], 'x.png', { type: 'image/png' }))
    const res = await h.request(`/api/uses/${use.id}/image`, {
      method: 'POST',
      user: 'u4',
      body: form,
    })
    expect(res.status).toBe(200)
    got = await json(await h.request(`/api/uses/${use.id}`))
    expect(got.imageSource).toBe('upload')
    const keys: string[] = []
    for await (const k of (await import('@underlay/protocol')).listAll(assets.store, 'avatars/'))
      keys.push(k)
    expect(keys).toHaveLength(1)
    expect(keys[0]).not.toContain('/link-')

    // Deleting the use deletes its images.
    await h.request(`/api/uses/${use.id}`, { method: 'DELETE', user: 'u4' })
    const left: string[] = []
    for await (const k of (await import('@underlay/protocol')).listAll(assets.store, 'avatars/'))
      left.push(k)
    expect(left).toEqual([])
  })

  it('never fetches a local or private address', async () => {
    const { h, db, declare } = await world()
    h.ports.publicAssets = { store: memoryStore(), baseUrl: 'https://assets.test' }
    outboundCalls.length = 0
    respondOutbound(
      () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
    )
    const a = await json(
      await declare('u4', { name: 'A', link: 'https://10.0.0.8/', collections: ['org/pub'] }),
    )
    const b = await json(
      await declare('u4', {
        name: 'B',
        link: 'https://redirects.example.org/',
        collections: ['org/pub'],
      }),
    )
    await h.drain()
    expect(outboundCalls.map((c) => c.url)).toEqual(['https://redirects.example.org/'])
    for (const id of [a.id, b.id]) {
      const [row] = await db.select().from(schema.uses).where(eq(schema.uses.id, id))
      expect(row!.imageUrl).toBe(null)
      expect(row!.socialImageCheckedAt).not.toBe(null)
    }
  })
})
