/**
 * The roster routes (api/org-members.ts) that replace better-auth's, and what a KF admin
 * who isn't a member may do in an org: manage its settings, never read its private data.
 */
import { and, eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import * as schema from '../src/db/schema.js'
import { cleanup } from './harness.js'
import { setup } from './kf-app.js'

afterAll(cleanup)

/**
 * Org "org" (org1) owned by o1, with admin a1 and member m1. u1 is a KF admin (fakeKf) in
 * no org; x is a stranger.
 */
async function org() {
  const s = await setup()
  const { h, db, user } = s
  await h.member('o1')
  for (const [id, role] of [
    ['a1', 'admin'],
    ['m1', 'member'],
  ] as const) {
    await user(id)
    await db.insert(schema.member).values({ organizationId: 'org1', userId: id, role })
  }
  await user('u1')
  await user('x')
  const idOf = async (userId: string) =>
    (
      await db
        .select({ id: schema.member.id })
        .from(schema.member)
        .where(and(eq(schema.member.organizationId, 'org1'), eq(schema.member.userId, userId)))
    )[0]!.id
  const roleOf = async (userId: string) =>
    (
      await db
        .select({ role: schema.member.role })
        .from(schema.member)
        .where(and(eq(schema.member.organizationId, 'org1'), eq(schema.member.userId, userId)))
    )[0]?.role ?? null
  const setRole = async (as: string, target: string, role: unknown, key?: string) =>
    s.call(`/api/accounts/org/members/${await idOf(target)}`, {
      method: 'PATCH',
      user: as,
      json: { role },
      ...(key ? { key } : {}),
    })
  const remove = async (as: string, target: string) =>
    s.call(`/api/accounts/org/members/${await idOf(target)}`, { method: 'DELETE', user: as })
  const invite = (as: string, json: unknown) =>
    s.call('/api/accounts/org/invitations', { method: 'POST', user: as, json })
  return { ...s, idOf, roleOf, setRole, remove, invite }
}

describe('a KF admin who is not a member', () => {
  it("manages the org's settings as an owner", async () => {
    const { call, setRole, roleOf, invite } = await org()
    const patch = await call('/api/accounts/org', {
      method: 'PATCH',
      user: 'u1',
      json: { displayName: 'Renamed', tagline: 'New' },
    })
    expect(patch.status).toBe(200)
    expect(
      (
        await call('/api/accounts/org/ark', {
          method: 'PATCH',
          user: 'u1',
          json: { naan: '45678' },
        })
      ).status,
    ).toBe(200)
    const roster = await call('/api/accounts/org/roster', { user: 'u1' })
    expect(roster.status).toBe(200)
    const body = (await roster.json()) as {
      viewer: Record<string, unknown>
      members: { userId: string; email: string }[]
    }
    expect(body.viewer).toMatchObject({ role: 'owner', member: null, kfAdmin: true })
    expect(body.members.map((m) => m.userId).sort()).toEqual(['a1', 'm1', 'o1'])
    expect((await setRole('u1', 'a1', 'owner')).status).toBe(200)
    expect(await roleOf('a1')).toBe('owner')
    expect((await invite('u1', { email: 'new@example.org', role: 'owner' })).status).toBe(201)
  })

  it("doesn't read the org's private data", async () => {
    const { call, h, db } = await org()
    const col = await h.collection('secret')
    await db
      .update(schema.collections)
      .set({ public: false })
      .where(eq(schema.collections.id, col.id))
    expect((await call('/api/collections/org/secret', { user: 'u1' })).status).toBe(404)
    expect((await call('/api/collections/org/secret', { user: 'o1' })).status).toBe(200)
    expect((await call('/api/accounts/org/uses', { user: 'u1' })).status).toBe(404)
    expect((await call('/api/orgs/org/locations', { user: 'u1' })).status).toBe(403)
    // The public page's member list: as an outsider sees it.
    const listed = (await (await call('/api/accounts/org/members', { user: 'u1' })).json()) as {
      role?: string
    }[]
    expect(listed.every((m) => m.role === undefined)).toBe(true)
    // Pins are chosen among the private collections too: members only.
    const pin = await call('/api/accounts/org', {
      method: 'PATCH',
      user: 'u1',
      json: { pinned: [] },
    })
    expect(pin.status).toBe(403)
  })

  it('may delete the org', async () => {
    const { call, db } = await org()
    expect((await call('/api/accounts/org', { method: 'DELETE', user: 'u1' })).status).toBe(200)
    expect(await db.select().from(schema.organization)).toEqual([])
  })

  it('with a write key, is no one: KF admins act in person, by session or admin key', async () => {
    const { call } = await org()
    for (const key of ['write', 'read', 'scoped'])
      expect(
        (
          await call('/api/accounts/org', {
            method: 'PATCH',
            user: 'u1',
            key,
            json: { tagline: 'x' },
          })
        ).status,
        key,
      ).toBe(403)
    expect(
      (
        await call('/api/accounts/org', {
          method: 'PATCH',
          user: 'u1',
          key: 'admin',
          json: { tagline: 'x' },
        })
      ).status,
    ).toBe(200)
  })
})

describe('the roster', () => {
  it('is for members and KF admins', async () => {
    const { call } = await org()
    expect((await call('/api/accounts/org/roster', { user: 'm1' })).status).toBe(200)
    expect((await call('/api/accounts/org/roster', { user: 'x' })).status).toBe(403)
    expect((await call('/api/accounts/org/roster')).status).toBe(401)
  })

  it('lists pending invitations, not accepted or canceled ones', async () => {
    const { call, db, invite } = await org()
    const made = (await (await invite('o1', { email: 'p@example.org' })).json()) as { id: string }
    await db.insert(schema.invitation).values({
      organizationId: 'org1',
      email: 'done@example.org',
      role: 'member',
      status: 'accepted',
      expiresAt: new Date(Date.now() + 1000),
      inviterId: 'o1',
    })
    const body = (await (await call('/api/accounts/org/roster', { user: 'm1' })).json()) as {
      invitations: { id: string }[]
    }
    expect(body.invitations.map((i) => i.id)).toEqual([made.id])
  })
})

describe('changing roles', () => {
  it('takes an owner or admin; an owner, to touch an owner', async () => {
    const { setRole, roleOf } = await org()
    expect((await setRole('m1', 'a1', 'member')).status).toBe(403)
    expect((await setRole('x', 'm1', 'admin')).status).toBe(403)
    expect((await setRole('a1', 'm1', 'owner')).status).toBe(403)
    expect((await setRole('a1', 'o1', 'member')).status).toBe(403)
    expect((await setRole('a1', 'm1', 'admin')).status).toBe(200)
    expect(await roleOf('m1')).toBe('admin')
    expect((await setRole('o1', 'm1', 'owner')).status).toBe(200)
    expect(await roleOf('m1')).toBe('owner')
  })

  it('refuses a role that is not one, and a write key acts as a member', async () => {
    const { setRole } = await org()
    for (const role of ['superadmin', 'owner,admin', ['owner'], null, 3])
      expect((await setRole('o1', 'm1', role)).status, JSON.stringify(role)).toBe(422)
    expect((await setRole('o1', 'm1', 'admin', 'write')).status).toBe(403)
    expect((await setRole('o1', 'm1', 'admin', 'admin')).status).toBe(200)
  })

  it('keeps an owner: the last one cannot step down', async () => {
    const { setRole, roleOf } = await org()
    expect((await setRole('o1', 'o1', 'admin')).status).toBe(422)
    expect(await roleOf('o1')).toBe('owner')
    await setRole('o1', 'a1', 'owner')
    expect((await setRole('o1', 'o1', 'admin')).status).toBe(200)
    expect((await setRole('a1', 'a1', 'member')).status).toBe(422)
  })

  it("is about this org's members only", async () => {
    const { call, db } = await org()
    await db.insert(schema.organization).values({ id: 'org2', name: 'Two', slug: 'two' })
    const [other] = await db
      .insert(schema.member)
      .values({ organizationId: 'org2', userId: 'x', role: 'member' })
      .returning()
    const res = await call(`/api/accounts/org/members/${other!.id}`, {
      method: 'PATCH',
      user: 'o1',
      json: { role: 'admin' },
    })
    expect(res.status).toBe(404)
    const gone = await call(`/api/accounts/org/members/${other!.id}`, {
      method: 'DELETE',
      user: 'o1',
    })
    expect(gone.status).toBe(404)
  })
})

describe('removing and leaving', () => {
  it('owners and admins remove members; only an owner removes an owner', async () => {
    const { remove, roleOf } = await org()
    expect((await remove('m1', 'a1')).status).toBe(403)
    expect((await remove('a1', 'o1')).status).toBe(403)
    expect((await remove('a1', 'm1')).status).toBe(200)
    expect(await roleOf('m1')).toBeNull()
  })

  it('anyone may leave, except the last owner', async () => {
    const { remove, roleOf, setRole } = await org()
    expect((await remove('m1', 'm1')).status).toBe(200)
    expect((await remove('o1', 'o1')).status).toBe(422)
    expect(await roleOf('o1')).toBe('owner')
    await setRole('o1', 'a1', 'owner')
    expect((await remove('o1', 'o1')).status).toBe(200)
    expect((await remove('a1', 'a1')).status).toBe(422)
  })

  it('leaving takes a session or an admin key', async () => {
    const { call, idOf, roleOf } = await org()
    const leave = async (key: string) =>
      call(`/api/accounts/org/members/${await idOf('m1')}`, { method: 'DELETE', user: 'm1', key })
    expect((await leave('read')).status).toBe(403)
    expect((await leave('write')).status).toBe(403)
    expect(await roleOf('m1')).toBe('member')
    expect((await leave('admin')).status).toBe(200)
    expect(await roleOf('m1')).toBeNull()
  })

  it("an owner's account can't be deleted while they are an org's only owner", async () => {
    const { call, roleOf, setRole } = await org()
    const del = () =>
      call('/api/accounts/me', {
        method: 'DELETE',
        user: 'o1',
        json: { confirmEmail: 'o1@example.org' },
      })
    const refused = await del()
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ orgs: ['org'] })
    expect(await roleOf('o1')).toBe('owner')
    await setRole('o1', 'a1', 'owner')
    expect((await del()).status).toBe(200)
    expect(await roleOf('a1')).toBe('owner')
  })

  it("an outsider can't tell whether a member id exists", async () => {
    const { call } = await org()
    const res = await call('/api/accounts/org/members/nope', { method: 'DELETE', user: 'x' })
    expect(res.status).toBe(403)
  })
})

describe('invitations', () => {
  it('owners and admins invite; inviting an owner takes one', async () => {
    const { invite } = await org()
    expect((await invite('m1', { email: 'a@example.org' })).status).toBe(403)
    expect((await invite('a1', { email: 'a@example.org', role: 'owner' })).status).toBe(403)
    expect((await invite('a1', { email: 'A@Example.org', role: 'admin' })).status).toBe(201)
    expect((await invite('o1', { email: 'b@example.org', role: 'owner' })).status).toBe(201)
    expect((await invite('o1', { email: 'nope', role: 'member' })).status).toBe(422)
    expect((await invite('o1', { email: 'c@example.org', role: 'root' })).status).toBe(422)
  })

  it('refuses a member, or someone already invited', async () => {
    const { invite } = await org()
    expect((await invite('o1', { email: 'm1@example.org' })).status).toBe(409)
    expect((await invite('o1', { email: 'new@example.org' })).status).toBe(201)
    expect((await invite('o1', { email: 'NEW@example.org' })).status).toBe(409)
  })

  it('are accepted by the person invited, with the role they were given', async () => {
    const { invite, call, roleOf } = await org()
    const { id } = (await (
      await invite('o1', { email: 'x@example.org', role: 'admin' })
    ).json()) as {
      id: string
    }
    const res = await call('/api/accounts/invitations/accept', {
      method: 'POST',
      user: 'x',
      json: { token: id },
    })
    expect(res.status).toBe(200)
    expect(await roleOf('x')).toBe('admin')
  })

  it('are canceled by owners and admins, once', async () => {
    const { invite, call } = await org()
    const { id } = (await (await invite('o1', { email: 'y@example.org' })).json()) as { id: string }
    const cancel = (as: string) =>
      call(`/api/accounts/org/invitations/${id}`, { method: 'DELETE', user: as })
    expect((await cancel('m1')).status).toBe(403)
    expect((await cancel('a1')).status).toBe(200)
    expect((await cancel('a1')).status).toBe(404)
  })
})

describe("better-auth's member routes", () => {
  it('point at the roster routes', async () => {
    const { call } = await org()
    for (const route of ['update-member-role', 'remove-member', 'invite-member', 'list-members']) {
      const res = await call(`/api/auth/organization/${route}`, { method: 'POST', user: 'o1' })
      expect(res.status, route).toBe(404)
      expect(((await res.json()) as { error: string }).error, route).toMatch(/\/api\/accounts/)
    }
  })
})
