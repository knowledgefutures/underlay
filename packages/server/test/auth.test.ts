import { makeSignature } from 'better-auth/crypto'
import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { authenticator, createAuth, keyConfig } from '../src/auth/auth.js'
import * as schema from '../src/db/schema.js'
import { cleanup, harness } from './harness.js'

afterAll(cleanup)

const Author = { type: 'object', properties: { name: { type: 'string' } } }

describe('better-auth on SQLite', () => {
  it('authenticates API keys with their scope and collection limits', async () => {
    const h = await harness()
    const user = await h.member('u1')
    const c = await h.collection('authors')
    await h.collection('other')
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      authHandler: (req) => auth.handler(req),
    }))
    const call = (path: string, key: string, body: unknown) =>
      app.fetch(
        new Request(`http://test${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )

    const write = await auth.api.createApiKey({
      body: { userId: user, metadata: { scope: 'write' } },
    })
    const read = await auth.api.createApiKey({ body: { userId: user } })
    const scoped = await auth.api.createApiKey({
      body: { userId: user, metadata: { scope: 'write', collectionIds: [c.id] } },
    })
    expect(write.key).toMatch(/^ul_/)

    expect(
      (await call('/api/collections/org/authors/push', write.key, { schemas: { Author } })).status,
    ).toBe(200)
    expect(
      (await call('/api/collections/org/authors/push', read.key, { schemas: { Author } })).status,
    ).toBe(403)
    // The scheme is case-insensitive.
    const lower = await app.fetch(
      new Request('http://test/api/collections/org/authors/push', {
        method: 'POST',
        headers: { authorization: `bearer  ${write.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ schemas: { Author } }),
      }),
    )
    expect(lower.status).toBe(200)
    expect(
      (await call('/api/collections/org/authors/push', 'ul_bogus', { schemas: { Author } })).status,
    ).toBe(401)
    expect(
      (await call('/api/collections/org/authors/push', scoped.key, { schemas: { Author } })).status,
    ).toBe(200)
    // A key limited to one collection is a stranger everywhere else.
    expect(
      (await call('/api/collections/org/other/push', scoped.key, { schemas: { Author } })).status,
    ).toBe(404)

    // A key acts with at most its scope: write keys as members, admin keys with the role,
    // unless confined to collections: such a key writes to them but never manages them.
    const admin = await auth.api.createApiKey({
      body: { userId: user, metadata: { scope: 'admin' } },
    })
    const scopedAdmin = await auth.api.createApiKey({
      body: { userId: user, metadata: { scope: 'admin', collectionIds: [c.id] } },
    })
    const send = (method: string, path: string, key: string, body?: unknown) =>
      app.fetch(
        new Request(`http://test${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      )
    for (const k of [write.key, scoped.key, scopedAdmin.key]) {
      expect(
        (await send('PATCH', '/api/collections/org/authors', k, { public: true })).status,
      ).toBe(403)
      expect((await send('DELETE', '/api/collections/org/authors', k)).status).toBe(403)
    }
    expect(
      (await send('PATCH', '/api/collections/org/authors', admin.key, { public: true })).status,
    ).toBe(200)

    // The collection is public now. A Bearer header with no token is a key that
    // doesn't verify, not an anonymous read (fetch trims `Bearer ` to `Bearer`).
    const get = (headers: Record<string, string>) =>
      app.fetch(new Request('http://test/api/collections/org/authors', { headers }))
    expect((await get({})).status).toBe(200)
    for (const authorization of ['Bearer', 'Bearer ', 'bearer \t ']) {
      const res = await get({ authorization })
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ error: 'Invalid or expired API key' })
    }

    // Keys are checked against their row; last_request is written once, not per call.
    const rows = async () =>
      (await h.ports.db.select().from(schema.apikey)).find(
        (k) => k.start === write.key.slice(0, 6),
      )!
    const first = (await rows()).lastRequest
    expect(first).not.toBeNull()
    await call('/api/collections/org/authors/push', write.key, { schemas: { Author } })
    expect((await rows()).lastRequest).toEqual(first)
    // A disabled key stops working once the isolate's copy of its row expires.
    keyConfig.cacheMs = 0
    await h.ports.db
      .update(schema.apikey)
      .set({ enabled: false })
      .where(eq(schema.apikey.id, (await rows()).id))
    expect(
      (await call('/api/collections/org/authors/push', write.key, { schemas: { Author } })).status,
    ).toBe(401)
    keyConfig.cacheMs = 30_000

    // The auth routes are mounted.
    const res = await app.fetch(new Request('http://test/api/auth/get-session'))
    expect(res.status).toBeLessThan(500)
  })

  it('keeps a key made for one organization inside it', async () => {
    const h = await harness()
    const user = await h.member('u1')
    await h.collection('authors')
    // A second organization the same person belongs to, as its owner, with a collection.
    await h.ports.db.insert(schema.organization).values({ id: 'org2', name: 'Two', slug: 'two' })
    await h.ports.db
      .insert(schema.member)
      .values({ organizationId: 'org2', userId: user, role: 'owner' })
    const [books] = await h.ports.db
      .insert(schema.collections)
      .values({ organizationId: 'org2', slug: 'books', name: 'books', privateSalt: 'salt' })
      .returning()
    await h.ports.db.insert(schema.placements).values({
      collectionId: books!.id,
      locationId: schema.PLATFORM_LOCATION_ID,
      role: 'primary',
      sets: 'public+private',
    })
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      authHandler: (req) => auth.handler(req),
    }))
    const send = (method: string, path: string, key: string, body?: unknown) =>
      app.fetch(
        new Request(`http://test${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      )
    const key = async (metadata: object) =>
      (await auth.api.createApiKey({ body: { userId: user, metadata } })).key
    // Made on an organization's keys page: for that organization. Made in the person's
    // own settings: for every organization they belong to.
    const forOne = await key({ scope: 'admin', organizationId: 'org1' })
    const forAll = await key({ scope: 'admin' })
    const slugs = async (k: string, path: string) =>
      ((await (await send('GET', path, k)).json()) as { slug: string }[]).map((c) => c.slug)

    // Both collections are private. The limited key is a member in its organization...
    expect((await send('GET', '/api/collections/org/authors', forOne)).status).toBe(200)
    expect(
      (await send('POST', '/api/collections/org/authors/push', forOne, { schemas: { Author } }))
        .status,
    ).toBe(200)
    expect(
      (await send('PATCH', '/api/collections/org/authors', forOne, { name: 'Authors' })).status,
    ).toBe(200)
    expect(await slugs(forOne, '/api/accounts/org/collections')).toEqual(['authors'])
    // ...and a stranger in the other, where its holder is the owner.
    expect((await send('GET', '/api/collections/two/books', forOne)).status).toBe(404)
    expect(
      (await send('POST', '/api/collections/two/books/push', forOne, { schemas: { Author } }))
        .status,
    ).toBe(404)
    expect(await slugs(forOne, '/api/accounts/two/collections')).toEqual([])
    expect(
      (await send('POST', '/api/accounts/two/collections', forOne, { slug: 'more' })).status,
    ).toBe(403)
    expect(
      (await send('POST', '/api/accounts/org/collections', forOne, { slug: 'more' })).status,
    ).toBe(201)
    // It is not its holder for account routes, as a collection-scoped key is not.
    expect((await send('GET', '/api/accounts/me', forOne)).status).toBe(403)
    // An organization its holder does not belong to: the limit gives nothing.
    await h.ports.db
      .insert(schema.organization)
      .values({ id: 'org3', name: 'Three', slug: 'three' })
    const elsewhere = await key({ scope: 'admin', organizationId: 'org3' })
    expect((await send('GET', '/api/collections/org/authors', elsewhere)).status).toBe(404)
    expect(
      (await send('POST', '/api/accounts/three/collections', elsewhere, { slug: 'x' })).status,
    ).toBe(403)

    // A key with no limit reaches both.
    expect((await send('GET', '/api/collections/org/authors', forAll)).status).toBe(200)
    expect((await send('GET', '/api/collections/two/books', forAll)).status).toBe(200)
    expect((await send('GET', '/api/accounts/me', forAll)).status).toBe(200)
  })

  it('gives a new user no organization', async () => {
    const h = await harness()
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const ctx = await auth.$context
    await ctx.internalAdapter.createUser({
      name: 'Ada',
      email: 'ada@example.org',
      emailVerified: true,
    })
    expect(await h.ports.db.select().from(schema.organization)).toEqual([])
    expect(await h.ports.db.select().from(schema.member)).toEqual([])
  })

  it('sends /login to KF Auth, and renders the page only to show an error', async () => {
    const h = await harness()
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      authHandler: (req) => auth.handler(req),
      renderPage: async () => new Response('page'),
    }))

    const res = await app.fetch(new Request('http://test/login'))
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.origin + location.pathname).toBe('http://kf/api/auth/oauth2/authorize')
    expect(location.searchParams.get('redirect_uri')).toBe(
      'http://test/api/auth/oauth2/callback/kf-auth',
    )
    // The state cookie must reach the browser, or the callback can't be checked.
    expect(res.headers.getSetCookie().some((c) => c.includes('better-auth.state'))).toBe(true)

    const failed = await app.fetch(new Request('http://test/login?error=auth_failed'))
    expect(await failed.text()).toBe('page')

    // return_to survives sign-in when it is a path on this site, and only then.
    const stateOf = async (q: string) => {
      await h.ports.db.delete(schema.verification)
      const r = await app.fetch(new Request(`http://test/login?return_to=${encodeURIComponent(q)}`))
      expect(r.status).toBe(302)
      const [v] = await h.ports.db.select().from(schema.verification)
      return JSON.parse(v!.value) as { callbackURL: string }
    }
    expect((await stateOf('/invitations/accept?token=t')).callbackURL).toBe(
      'http://test/invitations/accept?token=t',
    )
    // Record pages carry %-escaped URNs, which Better Auth refuses as a relative path.
    const record = '/elifepathways/mira/v/1.0.3/records/Evidence/urn%3Auuid%3A8f7f9f33'
    expect((await stateOf(record)).callbackURL).toBe(`http://test${record}`)
    expect((await stateOf('//evil.example/x')).callbackURL).toBe('http://test/dashboard')
    expect((await stateOf('/\\evil.example')).callbackURL).toBe('http://test/dashboard')
    expect((await stateOf('https://evil.example/')).callbackURL).toBe('http://test/dashboard')
  })

  it('takes the name and email KF Auth has now at every sign-in', async () => {
    const h = await harness()
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      authHandler: (req) => auth.handler(req),
      renderPage: async () => new Response('page'),
    }))

    // KF Auth: one person, whose email changes between sign-ins.
    let profile = { sub: 'kf-1', name: 'Gabe', email: 'gabe@old.example', email_verified: true }
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.startsWith('http://kf/api/auth/oauth2/token'))
        return Response.json({ access_token: 'at', token_type: 'Bearer', expires_in: 3600 })
      if (url.startsWith('http://kf/api/auth/oauth2/userinfo')) return Response.json(profile)
      return realFetch(input, init)
    }) as typeof fetch

    const signIn = async () => {
      const login = await app.fetch(new Request('http://test/login'))
      const state = new URL(login.headers.get('location')!).searchParams.get('state')!
      const cookie = login.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ')
      const res = await app.fetch(
        new Request(`http://test/api/auth/oauth2/callback/kf-auth?code=c&state=${state}`, {
          headers: { cookie },
        }),
      )
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).not.toContain('error')
    }
    const users = () =>
      h.ports.db
        .select({ id: schema.user.id, email: schema.user.email, name: schema.user.name })
        .from(schema.user)

    try {
      await signIn()
      const [first] = await users()
      expect(first).toMatchObject({ email: 'gabe@old.example', name: 'Gabe' })

      profile = { ...profile, name: 'Gabriel', email: 'gabe@new.example' }
      await signIn()
      expect(await users()).toEqual([{ id: first!.id, email: 'gabe@new.example', name: 'Gabriel' }])

      // An address another account here holds stays where it is; the sign-in still works.
      const ctx = await auth.$context
      await ctx.internalAdapter.createUser({
        name: 'Other',
        email: 'taken@example.org',
        emailVerified: true,
      })
      profile = { ...profile, email: 'taken@example.org' }
      await signIn()
      const [me] = await h.ports.db.select().from(schema.user).where(eq(schema.user.id, first!.id))
      expect(me!.email).toBe('gabe@new.example')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe('sessions', () => {
  it('ride in a signed cookie, so later requests skip the session lookup', async () => {
    const h = await harness()
    const user = await h.member('u1')
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
    }))
    const ctx = await auth.$context
    const session = await ctx.internalAdapter.createSession(user)
    const token = `${session.token}.${await makeSignature(session.token, ctx.secret)}`
    const signedIn = `${ctx.authCookies.sessionToken.name}=${token}`
    const context = async (cookie: string) => {
      const before = h.statements()
      const res = await app.fetch(new Request('http://test/api/context', { headers: { cookie } }))
      const body = (await res.json()) as { currentUser: { id: string } | null }
      expect(body.currentUser?.id).toBe(user)
      return { res, statements: h.statements() - before }
    }

    // The session is read once, and the response carries the cookie that caches it.
    const first = await context(signedIn)
    const cached = first.res.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${ctx.authCookies.sessionData.name}=`))
    expect(cached).toBeDefined()
    const withCache = await context(`${signedIn}; ${cached!.split(';')[0]}`)
    expect(withCache.statements).toBeLessThan(first.statements)
  })
})

describe('KF org links on organizations', () => {
  it('creates an org only on a KF account the creator belongs to', async () => {
    const h = await harness()
    const kf = {
      profile: async () => null,
      role: async () => null,
      address: async () => undefined,
      orgs: async () => [],
      entitled: async (_u: string, id: string) => id === 'kf-mine',
      isConsoleCall: async () => false,
    }
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
      kf,
    )
    const ctx = await auth.$context
    const user = await ctx.internalAdapter.createUser({
      name: 'Ada',
      email: 'ada@example.org',
      emailVerified: true,
    })
    const create = (slug: string, kfOrgId?: string) =>
      auth.api.createOrganization({ body: { name: slug, slug, userId: user.id, kfOrgId } as never })
    await create('mine', 'kf-mine')
    await expect(create('theirs', 'kf-theirs')).rejects.toThrow(/help@underlay\.org/)
    await expect(create('none')).rejects.toThrow(/help@underlay\.org/)
    const orgs = await h.ports.db.select().from(schema.organization)
    expect(orgs.map((o) => [o.slug, o.kfOrgId])).toEqual([['mine', 'kf-mine']])

    // Logos come from the upload only: better-auth's fields are any URL.
    await auth.api.createOrganization({
      body: {
        name: 'logo',
        slug: 'logo',
        userId: user.id,
        kfOrgId: 'kf-mine',
        logo: 'https://evil.example/x.png',
      } as never,
    })
    const [logo] = await h.ports.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.slug, 'logo'))
    expect(logo!.logo).toBeNull()
    expect(logo!.avatarUrl).toBeNull()
    await auth.api.createOrganization({
      body: {
        name: 'av',
        slug: 'av',
        userId: user.id,
        kfOrgId: 'kf-mine',
        avatarUrl: 'https://evil.example/x.png',
      } as never,
    })
    const [av] = await h.ports.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.slug, 'av'))
    expect(av!.avatarUrl).toBeNull()

    // better-auth's org update and delete are closed; the account routes apply the rules.
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      authHandler: (req) => auth.handler(req),
    }))
    for (const route of ['update', 'delete']) {
      const res = await app.fetch(
        new Request(`http://test/api/auth/organization/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ organizationId: 'org1' }),
        }),
      )
      expect(res.status).toBe(404)
    }
  })
})

describe('agent links', () => {
  it('serve push instructions for an agent key, and a 404 page for anything else', async () => {
    const h = await harness()
    const user = await h.member('u1')
    const c = await h.collection('notes')
    const other = await h.collection('other')
    await h.ports.db
      .update(schema.collections)
      .set({ name: '<script>alert("x")</script>' })
      .where(eq(schema.collections.id, c.id))
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      renderPage: async () => new Response('page'),
    }))
    const key = (metadata: Record<string, unknown>, userId = user) =>
      auth.api.createApiKey({ body: { userId, metadata } })
    // As the share panel makes them (web's share-panel.tsx).
    const agent = (await key({ scope: 'write', collectionIds: [c.id], agentShare: true })).key
    const page = (token: string) => app.fetch(new Request(`https://ul.example/agent/${token}`))

    let res = await page(agent)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    let html = await res.text()
    expect(html).toContain('https://ul.example/api/collections/org/notes/push')
    expect(html).toContain('https://ul.example/llms.txt')
    expect(html).toContain('no types yet')
    expect(html).toContain('&quot;base&quot;: null')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;')

    // The page's steps work with the page's key.
    const call = (method: string, path: string, body?: string, type = 'application/json') =>
      app.fetch(
        new Request(`http://test/api/collections/org/notes${path}`, {
          method,
          headers: { authorization: `Bearer ${agent}`, 'content-type': type },
          ...(body !== undefined ? { body } : {}),
        }),
      )
    const update = {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        key_points: { type: 'array', items: { type: 'string' } },
        source: { type: 'string' },
        timestamp: { type: 'string' },
      },
      required: ['title', 'summary'],
      additionalProperties: false,
    }
    const open = await call('POST', '/push', JSON.stringify({ base: null, schemas: { update } }))
    expect(open.status).toBe(200)
    const sid = ((await open.json()) as { session_id: string }).session_id
    const line = { id: 'u-1', type: 'update', data: { title: 'T', summary: 'S' } }
    expect(
      (await call('POST', `/push/${sid}/records`, JSON.stringify(line), 'application/x-ndjson'))
        .status,
    ).toBe(200)
    expect((await call('POST', `/push/${sid}/commit`)).status).toBe(201)
    html = await (await page(agent)).text()
    expect(html).toContain('<code>v1.0.0</code>')
    expect(html).toContain('Type <code>update</code>')
    expect(html).toContain('&quot;u-1&quot;')
    expect(html).not.toContain('no types yet')

    // Not an agent key, not confined to one collection, read-only, expired, or held by
    // someone who can't write there: the same 404 page.
    await h.ports.db.insert(schema.user).values({ id: 'u2', name: 'u2', email: 'u2@example.org' })
    const expired = await key({ scope: 'write', collectionIds: [c.id], agentShare: true })
    await h.ports.db
      .update(schema.apikey)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.apikey.id, expired.id))
    const refused = [
      (await key({ scope: 'write', collectionIds: [c.id] })).key,
      (await key({ scope: 'write', collectionIds: [c.id, other.id], agentShare: true })).key,
      (await key({ scope: 'read', collectionIds: [c.id], agentShare: true })).key,
      (await key({ scope: 'write', collectionIds: [c.id], agentShare: true }, 'u2')).key,
      expired.key,
      'ul_doesnotexistatall',
      'ul_%3Cbad%3E',
    ]
    for (const token of refused) {
      res = await page(token)
      expect(res.status, token).toBe(404)
      expect(await res.text()).toContain('Invalid or expired agent link')
    }
    // A path that isn't a key is a UI page (an org named "agent" keeps its collections).
    expect(await (await page('notes')).text()).toBe('page')
  })

  it('serves invitation links without reading their id as an API key', async () => {
    const h = await harness()
    const auth = createAuth(
      h.ports.db,
      {
        appUrl: 'http://test',
        secret: 'test-secret-test-secret-test-secret',
        oidc: {
          issuerUrl: 'http://kf',
          internalUrl: 'http://kf',
          clientId: 'x',
          clientSecret: 'y',
        },
      },
      () => {},
    )
    const app = createApp(() => ({
      ports: h.ports,
      config: { appUrl: 'http://test', deployment: 'test' },
      authenticate: authenticator(() => auth),
      renderPage: async () => new Response('page'),
    }))
    const get = (path: string) => app.fetch(new Request(`http://test${path}`))

    const res = await get('/invitations/accept?invitation=inv%201')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('page')
    // Links copied before the rename.
    const old = await get('/invitations/accept?token=inv%201')
    expect(old.status).toBe(302)
    expect(old.headers.get('location')).toBe('/invitations/accept?invitation=inv%201')
    // Elsewhere ?token= is still a key.
    expect((await get('/dashboard?token=inv1')).status).toBe(401)
  })
})
