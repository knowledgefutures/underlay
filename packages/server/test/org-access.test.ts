/**
 * access.ts's answers about orgs, for every kind of caller: the one place Underlay decides
 * who someone is in an org. Each row names a caller and what it must get.
 */
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  manageRole,
  memberOrgIds,
  memberRole,
  memberRoles,
  type Principal,
} from '../src/api/access.js'
import type { AppEnv } from '../src/app.js'
import { closedOrgRoute } from '../src/app.js'
import type { Kf } from '../src/auth/kf.js'
import * as schema from '../src/db/schema.js'
import { cleanup, type Harness, harness } from './harness.js'

afterAll(cleanup)

/** Calls KF Auth made: the cached profile, and the fresh role. */
const calls = { profile: 0, role: 0 }
/** KF admins as the cached profile has them, and as KF Auth says now. */
let cachedAdmins = new Set(['kf', 'kf-member', 'revoked'])
let freshAdmins = new Set(['kf', 'kf-member'])

const kf = {
  profile: async (id: string) => {
    calls.profile++
    return { name: id, image: null, role: cachedAdmins.has(id) ? 'admin' : 'user' }
  },
  role: async (id: string) => {
    calls.role++
    return freshAdmins.has(id) ? 'admin' : 'user'
  },
} as unknown as Kf

let h: Harness

/** An app answering for the principal in `x-principal` (JSON), with KF Auth unless `x-no-kf`. */
function app() {
  const a = new Hono<AppEnv>()
  a.use('*', async (c, next) => {
    c.set('ports', h.ports)
    c.set('config', { appUrl: 'http://test', deployment: 'test' })
    const p = c.req.header('x-principal')
    c.set('principal', p ? (JSON.parse(p) as Principal) : null)
    if (!c.req.header('x-no-kf')) c.set('kf', kf)
    await next()
  })
  a.all('/org1', async (c) =>
    c.json({
      member: await memberRole(c, 'org1'),
      memberWrite: await memberRole(c, 'org1', { write: true }),
      manage: await manageRole(c, 'org1'),
      orgIds: await memberOrgIds(c.var.ports.db, c.var.principal),
      roles: Object.fromEntries(await memberRoles(c.var.ports.db, c.var.principal)),
    }),
  )
  return a
}

async function ask(p: Principal | null, opts: { method?: string; noKf?: boolean } = {}) {
  const headers = new Headers()
  if (p) headers.set('x-principal', JSON.stringify(p))
  if (opts.noKf) headers.set('x-no-kf', '1')
  const res = await app().fetch(
    new Request('http://test/org1', { method: opts.method ?? 'GET', headers }),
  )
  return (await res.json()) as {
    member: string | null
    memberWrite: string | null
    manage: { role: string | null; member: string | null; kfAdmin: boolean }
    orgIds: string[]
    roles: Record<string, string>
  }
}

const session = (userId: string, more: Partial<Principal> = {}): Principal => ({
  userId,
  scope: 'session',
  collectionIds: null,
  ...more,
})
const key = (userId: string, scope: Principal['scope'], more: Partial<Principal> = {}) =>
  session(userId, { scope, ...more })

beforeAll(async () => {
  h = await harness()
  const { db } = h.ports
  await db.insert(schema.organization).values([
    { id: 'org1', name: 'One', slug: 'one' },
    { id: 'org2', name: 'Two', slug: 'two' },
  ])
  for (const id of ['owner', 'admin', 'member', 'kf', 'kf-member', 'revoked', 'stranger'])
    await db.insert(schema.user).values({ id, name: id, email: `${id}@example.org` })
  await db.insert(schema.member).values([
    { organizationId: 'org1', userId: 'owner', role: 'owner' },
    { organizationId: 'org1', userId: 'admin', role: 'admin' },
    { organizationId: 'org1', userId: 'member', role: 'member' },
    { organizationId: 'org2', userId: 'admin', role: 'owner' },
    { organizationId: 'org1', userId: 'kf-member', role: 'member' },
  ])
})

describe('memberRole and manageRole', () => {
  // [caller, member role, member role for a change, manage role, via KF admin]
  const rows: [string, Principal | null, string | null, string | null, string | null, boolean][] = [
    ['anonymous', null, null, null, null, false],
    ['owner, signed in', session('owner'), 'owner', 'owner', 'owner', false],
    ['admin, signed in', session('admin'), 'admin', 'admin', 'admin', false],
    ['member, signed in', session('member'), 'member', 'member', 'member', false],
    ['stranger, signed in', session('stranger'), null, null, null, false],
    ["admin's admin key", key('admin', 'admin'), 'admin', 'admin', 'admin', false],
    ["admin's write key: a member", key('admin', 'write'), 'member', 'member', 'member', false],
    ["admin's read key: no one, for a change", key('admin', 'read'), 'member', null, null, false],
    [
      "admin's key confined to a collection: no one in the org",
      key('admin', 'admin', { collectionIds: ['c1'] }),
      null,
      null,
      null,
      false,
    ],
    [
      "admin's key made for org1",
      key('admin', 'admin', { onlyOrgId: 'org1' }),
      'admin',
      'admin',
      'admin',
      false,
    ],
    [
      "admin's key made for org2: no one in org1",
      key('admin', 'admin', { onlyOrgId: 'org2' }),
      null,
      null,
      null,
      false,
    ],
    [
      "org1's admin key: its owner",
      key('org1', 'admin', { orgId: 'org1' }),
      'owner',
      'owner',
      'owner',
      false,
    ],
    [
      "org1's write key: a member",
      key('org1', 'write', { orgId: 'org1' }),
      'member',
      'member',
      'member',
      false,
    ],
    [
      "org2's key: no one in org1",
      key('org2', 'admin', { orgId: 'org2' }),
      null,
      null,
      null,
      false,
    ],
    ['KF admin, signed in', session('kf'), null, null, 'owner', true],
    ['KF admin who is a member', session('kf-member'), 'member', 'member', 'owner', true],
    ["KF admin's admin key", key('kf', 'admin'), null, null, 'owner', true],
    ["KF admin's write key", key('kf', 'write'), null, null, null, false],
    ["KF admin's read key", key('kf', 'read'), null, null, null, false],
    [
      "KF admin's key confined to a collection",
      key('kf', 'admin', { collectionIds: ['c1'] }),
      null,
      null,
      null,
      false,
    ],
    [
      "KF admin's key made for org1: KF admins act unscoped",
      key('kf', 'admin', { onlyOrgId: 'org1' }),
      null,
      null,
      null,
      false,
    ],
    [
      "KF admin's key made for org2",
      key('kf', 'admin', { onlyOrgId: 'org2' }),
      null,
      null,
      null,
      false,
    ],
    ['KF admin revoked since the profile was cached', session('revoked'), null, null, null, false],
  ]
  for (const [name, p, member, memberWrite, manage, kfAdmin] of rows) {
    it(name, async () => {
      const got = await ask(p)
      expect(got.member).toBe(member)
      expect(got.memberWrite).toBe(memberWrite)
      expect(got.manage).toEqual({ role: manage, member: memberWrite, kfAdmin })
    })
  }

  it('without KF Auth, no one is a KF admin', async () => {
    expect((await ask(session('kf'), { noKf: true })).manage.role).toBeNull()
  })

  it('a KF admin never reads as a member', async () => {
    const got = await ask(session('kf'))
    expect(got.orgIds).toEqual([])
    expect(got.roles).toEqual({})
  })

  it('asks KF Auth fresh only for a cached KF admin, and never for an owner', async () => {
    calls.profile = 0
    calls.role = 0
    await ask(session('owner'))
    expect(calls).toEqual({ profile: 0, role: 0 })
    await ask(session('stranger'))
    expect(calls).toEqual({ profile: 1, role: 0 })
    await ask(session('kf'))
    expect(calls).toEqual({ profile: 2, role: 1 })
  })

  it('reads a promotion once the cached profile has it', async () => {
    freshAdmins = new Set([...freshAdmins, 'stranger'])
    expect((await ask(session('stranger'))).manage.kfAdmin).toBe(false)
    cachedAdmins = new Set([...cachedAdmins, 'stranger'])
    expect((await ask(session('stranger'))).manage.kfAdmin).toBe(true)
    freshAdmins.delete('stranger')
    cachedAdmins.delete('stranger')
  })
})

describe('memberOrgIds and memberRoles', () => {
  it('list the orgs a caller reads as a member, as their key allows', async () => {
    expect((await ask(session('admin'))).orgIds.sort()).toEqual(['org1', 'org2'])
    expect((await ask(session('admin'))).roles).toEqual({ org1: 'admin', org2: 'owner' })
    expect((await ask(key('admin', 'write'))).roles).toEqual({ org1: 'member', org2: 'member' })
    expect((await ask(key('admin', 'admin', { onlyOrgId: 'org2' }))).orgIds).toEqual(['org2'])
    expect((await ask(key('admin', 'admin', { collectionIds: ['c1'] }))).orgIds).toEqual([])
    // An org's own key reads as a member of its org.
    expect((await ask(key('org1', 'read', { orgId: 'org1' }))).orgIds).toEqual(['org1'])
    expect((await ask(null)).orgIds).toEqual([])
  })
})

describe("better-auth's organization routes", () => {
  it('stay open for making an org and listing your own', () => {
    expect(closedOrgRoute('/api/auth/organization/create')).toBeNull()
    expect(closedOrgRoute('/api/auth/organization/list')).toBeNull()
    expect(closedOrgRoute('/api/auth/organization/create/')).toBeNull()
    expect(closedOrgRoute('/api/auth/sign-in/oauth2')).toBeNull()
    expect(closedOrgRoute('/api/auth/api-key/create')).toBeNull()
  })

  it('are closed otherwise, however the path is written', () => {
    for (const path of [
      '/api/auth/organization/update',
      '/api/auth/organization/update-member-role',
      '/api/auth/organization/remove-member',
      '/api/auth/organization/invite-member',
      '/api/auth/organization/list-members',
      '/api/auth/organization/set-active',
      '/api/auth/organization/get-full-organization',
      '/api/auth/organization/has-permission',
      '/api/auth//organization//update-member-role',
      '/api/auth/Organization/Update-Member-Role',
      '/api/auth/%6Frganization/remove-member',
      '/api/auth/organization/remove-member%2F',
      '/api/auth/organization/%E0%A4%A',
      '/api/auth/organization/create/extra',
    ])
      expect(closedOrgRoute(path), path).not.toBeNull()
  })
})
