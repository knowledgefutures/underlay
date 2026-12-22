/** People, their addresses and their sign-ins as KF Auth has them, over the real auth and KF client. */
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { authenticator, createAuth, keyConfig } from '../src/auth/auth.js'
import { createKf } from '../src/auth/kf.js'
import * as schema from '../src/db/schema.js'
import { memoryRateLimiter } from '../src/lib/limits.js'
import { cleanup, harness } from './harness.js'
import { kfConsole } from './kf-console.js'

afterAll(cleanup)

const realFetch = globalThis.fetch
beforeEach(() => void (keyConfig.cacheMs = 0))
afterEach(() => {
  globalThis.fetch = realFetch
  keyConfig.cacheMs = 30_000
})

/** KF Auth with `people` (KF id → address), and the app; `signIn` is one of them signing in. */
async function world(people: Record<string, string>) {
  const h = await harness()
  const { db } = h.ports
  let who = ''
  const kfState = { down: false, verified: true, orgs: {} as Record<string, string[]> }
  const kfFetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('http://kf/')) return realFetch(input)
    if (url.endsWith('/oauth2/token'))
      return Response.json({ access_token: 'at', token_type: 'Bearer', expires_in: 3600 })
    if (url.endsWith('/oauth2/userinfo'))
      return Response.json({ sub: who, name: who, email: people[who], email_verified: true })
    if (kfState.down) return new Response('{}', { status: 503 })
    const orgs = /\/internal\/users\/([^/]+)\/orgs$/.exec(url)
    if (orgs)
      return Response.json({
        orgs: (kfState.orgs[orgs[1]!] ?? []).map((id) => ({ id, name: id, slug: id, role: 'm' })),
      })
    const search = /\/internal\/users\/search\?q=(.+)$/.exec(url)
    if (search) {
      const q = decodeURIComponent(search[1]!)
      return Response.json({
        users: Object.keys(people)
          .filter((id) => people[id] === q)
          .map((id) => ({ id })),
      })
    }
    const id = /\/internal\/users\/([^/]+)$/.exec(url)?.[1]
    return id && people[id]
      ? Response.json({ id, email: people[id], emailVerified: kfState.verified })
      : new Response('{}', { status: 404 })
  }) as typeof fetch
  globalThis.fetch = kfFetch
  const kfClient = createKf(
    db,
    { issuerUrl: 'http://kf', internalUrl: 'http://kf', clientId: 'x', clientSecret: 'y' },
    kfFetch,
  )
  const console_ = await kfConsole(db)
  const kf = { ...kfClient, isConsoleCall: console_.kf.isConsoleCall }
  const oidc = {
    issuerUrl: 'http://kf',
    internalUrl: 'http://kf',
    clientId: 'x',
    clientSecret: 'y',
  }
  const auth = createAuth(
    db,
    { appUrl: 'http://test', secret: 'test-secret-test-secret-test-secret', oidc },
    () => {},
    kf,
  )
  const app = createApp(() => ({
    ports: h.ports,
    config: { appUrl: 'http://test', deployment: 'test' },
    kf,
    authenticate: authenticator(() => auth),
    authHandler: (req) => auth.handler(req),
  }))
  const cookies = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
  const signIn = async (kfId: string) => {
    who = kfId
    const login = await app.fetch(new Request('http://test/login'))
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!
    const res = await app.fetch(
      new Request(`http://test/api/auth/oauth2/callback/kf-auth?code=c&state=${state}`, {
        headers: { cookie: cookies(login) },
      }),
    )
    return { location: res.headers.get('location')!, cookie: cookies(res) }
  }
  const call = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; json?: unknown } = {},
  ) =>
    app.fetch(
      new Request(`http://test${path}`, {
        method: init.method ?? 'GET',
        headers: { 'content-type': 'application/json', origin: 'http://test', ...init.headers },
        ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
      }),
    )
  /** The user here that a KF user signs in as. */
  const userOf = async (kfId: string) => {
    const [row] = await db
      .select({ id: schema.user.id, email: schema.user.email })
      .from(schema.user)
      .innerJoin(schema.account, eq(schema.account.userId, schema.user.id))
      .where(eq(schema.account.accountId, kfId))
    return row ?? null
  }
  /** An event from KF Auth, as its webhook sends it. */
  const event = async (name: string, userId: string, signed?: string) => {
    const body = JSON.stringify({ event: name, data: { userId } })
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signed ?? body))
    const token = await console_.sign('http://test/api/kf/webhooks', {
      htm: 'POST',
      body_sha256: Buffer.from(digest).toString('base64url'),
    })
    return app.fetch(
      new Request('http://test/api/kf/webhooks', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'kf-console-token': token },
        body,
      }),
    )
  }
  return { h, db, auth, kf, people, kfState, signIn, call, userOf, event }
}

describe('signing in by KF user', () => {
  it('gives an address that changed hands to a new account, and keeps the first one', async () => {
    const { people, signIn, userOf } = await world({ ada: 'info@org.example' })
    await signIn('ada')
    const ada = await userOf('ada')
    people.ada = 'ada@new.example'
    people.bob = 'info@org.example'
    expect((await signIn('bob')).location).not.toContain('error')
    const bob = await userOf('bob')
    expect(bob!.id).not.toBe(ada!.id)
    expect(bob!.email).toBe('info@org.example')
    expect(await userOf('ada')).toEqual({ id: ada!.id, email: 'ada@new.example' })
    await signIn('ada')
    expect((await userOf('ada'))!.id).toBe(ada!.id)
  })

  it('keeps an account with its KF user while KF Auth cannot say who has the address', async () => {
    const { people, kfState, signIn, userOf } = await world({ ada: 'info@org.example' })
    await signIn('ada')
    const ada = await userOf('ada')
    people.ada = 'ada@new.example'
    people.bob = 'info@org.example'
    kfState.down = true
    const res = await signIn('bob')
    expect(res.location).toContain('/login?error=unable_to_link_account')
    expect(res.cookie).not.toContain('session_token')
    expect(await userOf('bob')).toBeNull()
    expect((await userOf('ada'))!.id).toBe(ada!.id)
  })

  it('links an account from v1, which has no KF user yet, by its address', async () => {
    const { db, signIn, userOf } = await world({ ada: 'Ada@Org.example' })
    await db
      .insert(schema.user)
      .values({ id: 'v1-ada', name: 'Ada', email: 'ada@org.example', emailVerified: true })
    expect((await signIn('ada')).location).not.toContain('error')
    expect((await userOf('ada'))!.id).toBe('v1-ada')
  })

  it("lists the KF organizations of the person's own KF user", async () => {
    const { people, kf, kfState, signIn, userOf } = await world({ ada: 'info@org.example' })
    await signIn('ada')
    people.ada = 'ada@new.example'
    people.bob = 'info@org.example'
    kfState.orgs.bob = ['kf-bob']
    const { id } = (await userOf('ada'))!
    expect(await kf.orgs(id)).toEqual([])
    expect(await kf.entitled(id, 'kf-bob')).toBe(false)
  })
})

describe('adding people by address', () => {
  async function withOrg() {
    const w = await world({ own: 'own@org.example', ada: 'info@org.example' })
    const owner = await w.signIn('own')
    await w.signIn('ada')
    const ada = (await w.userOf('ada'))!
    await w.db.insert(schema.organization).values({ id: 'org1', name: 'Org', slug: 'org' })
    await w.db.insert(schema.member).values({
      organizationId: 'org1',
      userId: (await w.userOf('own'))!.id,
      role: 'owner',
    })
    const add = async () =>
      (await (
        await w.call('/api/accounts/org/members', {
          method: 'POST',
          headers: { cookie: owner.cookie },
          json: { email: 'info@org.example' },
        })
      ).json()) as { status: string }
    const isMember = async (userId: string) =>
      (await w.db.select().from(schema.member).where(eq(schema.member.userId, userId))).length > 0
    return { ...w, ada, add, isMember }
  }

  it('adds the person who has it now', async () => {
    const { ada, add, isMember } = await withOrg()
    expect((await add()).status).toBe('added')
    expect(await isMember(ada.id)).toBe(true)
  })

  it('waits for the new holder when it changed hands', async () => {
    const { ada, add, isMember, people, signIn, userOf } = await withOrg()
    people.ada = 'ada@new.example'
    people.bob = 'info@org.example'
    expect((await add()).status).toBe('pending')
    expect(await isMember(ada.id)).toBe(false)
    await signIn('bob')
    expect(await isMember((await userOf('bob'))!.id)).toBe(true)
    await signIn('ada')
    expect(await isMember(ada.id)).toBe(false)
  })

  it('waits for a sign-in while KF Auth cannot confirm it', async () => {
    const { ada, add, isMember, kfState, signIn } = await withOrg()
    kfState.down = true
    expect((await add()).status).toBe('pending')
    expect(await isMember(ada.id)).toBe(false)
    kfState.down = false
    await signIn('ada')
    expect(await isMember(ada.id)).toBe(true)
  })

  it('waits while the address is not verified', async () => {
    const { ada, add, isMember, kfState } = await withOrg()
    kfState.verified = false
    expect((await add()).status).toBe('pending')
    expect(await isMember(ada.id)).toBe(false)
  })

  it('lets only the current holder accept an invitation', async () => {
    const { db, call, people, signIn, ada, isMember } = await withOrg()
    await db.insert(schema.invitation).values({
      id: 'inv1',
      organizationId: 'org1',
      email: 'info@org.example',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000),
      inviterId: ada.id,
    })
    const { cookie } = await signIn('ada')
    people.ada = 'ada@new.example'
    const res = await call('/api/accounts/invitations/accept', {
      method: 'POST',
      headers: { cookie },
      json: { token: 'inv1' },
    })
    expect(res.status).toBe(404)
    expect(await isMember(ada.id)).toBe(false)
  })
})

describe('events from KF Auth', () => {
  async function withKeys() {
    const w = await world({ ada: 'ada@org.example' })
    const { cookie } = await w.signIn('ada')
    const { id } = (await w.userOf('ada'))!
    const mine = await w.auth.api.createApiKey({
      body: { userId: id, metadata: { scope: 'write' } },
    })
    const off = await w.auth.api.createApiKey({ body: { userId: id } })
    await w.db.update(schema.apikey).set({ enabled: false }).where(eq(schema.apikey.id, off.id))
    const works = async (key: string) =>
      (await w.call('/api/accounts/me', { headers: { authorization: `Bearer ${key}` } })).status
    const sessions = async () => (await w.db.select().from(schema.session)).length
    return { ...w, cookie, id, mine, off, works, sessions }
  }

  it('ends sessions and disables keys on a ban, and restores those keys after it', async () => {
    const { event, mine, off, works, sessions, call, cookie, db } = await withKeys()
    expect(await works(mine.key)).toBe(200)
    expect((await event('user.banned', 'ada')).status).toBe(200)
    expect(await sessions()).toBe(0)
    expect(await works(mine.key)).toBe(401)
    // The cookie's copy of the session makes and changes no keys, whatever the query says.
    for (const query of ['', '?disableCookieCache='])
      for (const [path, json] of [
        ['create', { name: 'k' }],
        ['update', { keyId: mine.id, enabled: true }],
      ] as const)
        expect(
          (
            await call(`/api/auth/api-key/${path}${query}`, {
              method: 'POST',
              headers: { cookie },
              json,
            })
          ).status,
        ).toBe(401)
    // Sent twice, it changes nothing more.
    await event('user.banned', 'ada')
    await event('user.unbanned', 'ada')
    expect(await works(mine.key)).toBe(200)
    expect(await works(off.key)).toBe(401)
    const [row] = await db.select().from(schema.apikey).where(eq(schema.apikey.id, mine.id))
    expect(JSON.parse(row!.metadata!)).toEqual({ scope: 'write' })
  })

  it('ends sessions when KF Auth revokes them all, and follows a new address', async () => {
    const { event, mine, works, sessions, people, userOf } = await withKeys()
    expect((await event('user.sessions-revoked', 'someone-else')).status).toBe(200)
    expect(await sessions()).toBe(1)
    await event('user.sessions-revoked', 'ada')
    expect(await sessions()).toBe(0)
    expect(await works(mine.key)).toBe(200)
    people.ada = 'ada@new.example'
    await event('user.updated', 'ada')
    expect((await userOf('ada'))!.email).toBe('ada@new.example')
  })

  it('takes them whatever the request budget', async () => {
    const { h, event, call, sessions } = await withKeys()
    h.ports.rateLimit = memoryRateLimiter({ anon: 0, user: 0, page: 0 })
    expect((await call('/api/health')).status).toBe(429)
    expect((await event('user.banned', 'ada')).status).toBe(200)
    expect(await sessions()).toBe(0)
  })

  it('takes only a call signed for its body', async () => {
    const { event, call, sessions } = await withKeys()
    expect((await event('user.banned', 'ada', '{"event":"user.updated"}')).status).toBe(401)
    const json = { event: 'user.banned', data: { userId: 'ada' } }
    expect((await call('/api/kf/webhooks', { method: 'POST', json })).status).toBe(401)
    expect(await sessions()).toBe(1)
  })
})

describe('making a key', () => {
  it('takes limits that name something', async () => {
    const { call, signIn } = await world({ ada: 'ada@org.example' })
    const { cookie } = await signIn('ada')
    const create = async (metadata: unknown) =>
      (
        await call('/api/auth/api-key/create', {
          method: 'POST',
          headers: { cookie },
          json: { name: 'k', metadata },
        })
      ).status
    expect(await create({ scope: 'write', collectionIds: ['c1'] })).toBe(200)
    expect(await create({ scope: 'write' })).toBe(200)
    for (const collectionIds of [[], 'c1', [1], ['']])
      expect(await create({ scope: 'write', collectionIds })).toBe(400)
    expect(await create({ scope: 'write', organizationId: '' })).toBe(400)
  })
})
