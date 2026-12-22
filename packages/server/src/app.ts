/**
 * The Hono app. Runtime-agnostic: each entry (Node, Worker) supplies a function
 * that builds the ports, config and authenticator for a request, and everything
 * below reads them from the context.
 */
import { type Context, type ExecutionContext, Hono } from 'hono'

import type { Principal } from './api/access.js'
import { accountRoutes } from './api/accounts.js'
import { adminRoutes } from './api/admin.js'
import { agentRoutes } from './api/agent.js'
import { arkRoutes } from './api/ark.js'
import { avatarRoutes } from './api/avatars.js'
import { BodyTooLarge, limitJson, MAX_JSON_BYTES, readBytes } from './api/body.js'
import { cleanupRoutes } from './api/cleanup.js'
import { cliRoutes } from './api/cli.js'
import { collectionRoutes } from './api/collections.js'
import { commitRoutes } from './api/commits.js'
import { exportRoutes } from './api/export.js'
import { fileRoutes } from './api/files.js'
import { imageRoutes } from './api/images.js'
import { KF_WEBHOOK_PATH, kfWebhookRoutes } from './api/kf-webhooks.js'
import { linkRoutes } from './api/links.js'
import { locationRoutes } from './api/locations.js'
import { manageRoutes } from './api/manage.js'
import { orgMemberRoutes } from './api/org-members.js'
import { pushRoutes } from './api/push.js'
import { recordRoutes } from './api/records.js'
import { schemaRoutes } from './api/schemas.js'
import { starRoutes } from './api/stars.js'
import { statsRoutes } from './api/stats.js'
import { syncRoutes } from './api/sync.js'
import { textRoutes } from './api/text.js'
import { uploadRoutes } from './api/uploads.js'
import { useRoutes } from './api/uses.js'
import { versionRoutes } from './api/versions.js'
import { webhookRoutes } from './api/webhooks.js'
import type { Kf } from './auth/kf.js'
import { type Meter, meter, newMeter } from './billing/usage.js'
import { clientIp, requestCost } from './lib/limits.js'
import { cachedPage } from './page-cache.js'
import type { Ports } from './ports.js'

export interface AppConfig {
  /** Public origin, e.g. https://staging.underlay.org */
  appUrl: string
  /** "staging", "next", "production" or "dev": shown in /api/health. */
  deployment: string
  /** KF Auth URLs the UI links to (account settings, sign-out). */
  kfAuthUrl?: string | undefined
  kfAccountUrl?: string | undefined
}

/** `setCookie` takes cookies the session lookup set, for the response. */
export type Authenticate = (
  req: Request,
  ports: Ports,
  setCookie?: (value: string) => void,
) => Promise<Principal | null>

/**
 * What one page view's in-process API calls share: the caller, authenticated
 * once for the page, and collection access, resolved once per collection.
 */
export interface PageContext {
  principal: Principal | null
  access: Map<string, Promise<unknown>>
}

export type AppEnv = {
  Bindings: Record<string, unknown>
  Variables: {
    ports: Ports
    config: AppConfig
    principal: Principal | null
    /** KF Auth profile and orgs; null where the deployment has no KF Auth. */
    kf: Kf | null
    /** This request's usage (billing/usage.ts). */
    meter: Meter
    /** Set on the page renderer's in-process API calls: what the page's calls share. */
    page: PageContext | null
  }
}

/**
 * Builds a request's ports, config and authenticator. Runs per request: on
 * Workers, bindings and the execution context belong to the invocation.
 */
export type Setup = (c: Context<AppEnv>) => {
  ports: Ports
  config: AppConfig
  authenticate: Authenticate
  kf?: Kf
  /** better-auth's own routes (/api/auth/*): sign-in, callbacks, sessions, keys, orgs. */
  authHandler?: (req: Request) => Promise<Response>
  /**
   * Server-side rendering of UI pages (packages/web). `api` calls this app
   * in-process: a Worker can't fetch its own zone (build doc finding 9), and on
   * Node it saves a loopback round trip.
   */
  renderPage?: RenderPage
}

export type RenderPage = ((
  req: Request,
  api: (req: Request) => Promise<Response>,
) => Promise<Response>) & {
  /** Which build renders pages (the web app's hashed assets): part of a cached page's key. */
  buildId?: string
}

/**
 * better-auth's organization routes check membership themselves, apart from access.ts, and
 * skip Underlay's rules (slugs, logos, an org that still holds collections). Two stay open:
 * making an org (its hooks check the KF account, auth.ts) and listing your own. The others
 * are refused, the ones the account and roster routes replace with a pointer to them. The
 * path is normalized first, so `//`, case or escapes can't reach a route this would refuse.
 */
const OPEN_ORG_ROUTES = new Set(['create', 'list'])
const MOVED_ORG_ROUTES: Record<string, string> = {
  update: 'Update an organization with PATCH /api/accounts/:slug',
  delete: 'Delete an organization with DELETE /api/accounts/:slug',
  'list-members': 'List members with GET /api/accounts/:slug/roster',
  'list-invitations': 'List invitations with GET /api/accounts/:slug/roster',
  'update-member-role': 'Change a role with PATCH /api/accounts/:slug/members/:memberId',
  'remove-member': 'Remove a member with DELETE /api/accounts/:slug/members/:memberId',
  leave: 'Leave with DELETE /api/accounts/:slug/members/:memberId (your own)',
  'invite-member': 'Invite with POST /api/accounts/:slug/invitations',
  'cancel-invitation': 'Cancel with DELETE /api/accounts/:slug/invitations/:id',
  'accept-invitation': 'Accept with POST /api/accounts/invitations/accept',
}

/** Why an /api/auth path is refused, for an organization route that isn't open; else null. */
export function closedOrgRoute(path: string): string | null {
  let p = path
  try {
    p = decodeURIComponent(path)
  } catch {
    return 'Not found'
  }
  const parts = p.toLowerCase().split('/').filter(Boolean)
  const at = parts.indexOf('organization')
  if (at === -1) return null
  const route = parts.slice(at + 1).join('/')
  if (OPEN_ORG_ROUTES.has(route)) return null
  return MOVED_ORG_ROUTES[route] ?? 'Not found'
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Robots that open a page when a person asks an assistant about it, not to crawl or train. */
const USER_FETCHERS = ['Claude-User', 'ChatGPT-User', 'Perplexity-User', 'MistralAI-User']

export function createApp(setup: Setup) {
  const app = new Hono<AppEnv>()
  /** Requests the page renderer makes to this app in-process, with their page's context. */
  const inProcess = new WeakMap<Request, PageContext>()

  // For every response, unless its route set a stricter one (the agent page). HSTS is for this
  // host alone, and only where the site is on https.
  app.use('*', async (c, next) => {
    await next()
    if (inProcess.has(c.req.raw)) return
    const headers: Record<string, string> = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'content-security-policy': "frame-ancestors 'self'",
    }
    if ((c.var.config?.appUrl ?? c.req.url).startsWith('https://'))
      headers['strict-transport-security'] = 'max-age=15552000'
    const missing = Object.entries(headers).filter(([name]) => !c.res.headers.has(name))
    try {
      for (const [name, value] of missing) c.res.headers.set(name, value)
    } catch {
      // A response with immutable headers (one fetched from elsewhere): copy it.
      c.res = new Response(c.res.body, c.res)
      for (const [name, value] of missing) c.res.headers.set(name, value)
    }
  })

  // Sized org images: public, so before the session is read (api/images.ts).
  app.route(
    '/',
    imageRoutes((c) => setup(c as Context<AppEnv>).ports),
  )

  // The auth routes come before the principal is known: their budget is the IP's.
  app.use('/api/auth/*', async (c, next) => {
    const limiter = setup(c).ports.rateLimit
    if (!limiter || inProcess.has(c.req.raw)) return next()
    if (await limiter.check('page', `auth:${clientIp(c.req.raw.headers)}`)) return next()
    c.header('Retry-After', '60')
    return c.json({ error: 'Rate limit exceeded', statusCode: 429 }, 429)
  })

  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    const closed = closedOrgRoute(c.req.path)
    if (closed) return c.json({ error: closed, statusCode: 404 }, 404)
    const { authHandler } = setup(c)
    if (!authHandler) return c.json({ error: 'Auth is not configured', statusCode: 404 }, 404)
    if (!c.req.raw.body) return authHandler(c.req.raw)
    try {
      const body = await readBytes(c, MAX_JSON_BYTES)
      const { method, headers } = c.req.raw
      return await authHandler(new Request(c.req.url, { method, headers, body }))
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err
      return c.json({ error: `Body exceeds ${MAX_JSON_BYTES} bytes`, statusCode: 413 }, 413)
    }
  })

  app.use('*', (c, next) => {
    limitJson(c)
    return next()
  })

  // Pages that moved: the protocol into the docs, the steward hub to /admin.
  app.get('/protocol', (c) => c.redirect('/docs/protocol', 301))
  app.get('/superadmin', (c) => c.redirect('/admin', 301))

  // Old blog URLs: the posts moved to the KF site under the same slugs
  // (web's lib/kf-updates.ts links there too). `blog` is a reserved org slug.
  const KF_SITE = 'https://www.knowledgefutures.org'
  app.get('/blog', (c) => c.redirect(`${KF_SITE}/?tag=underlay`, 301))
  app.get('/blog/:slug', (c) => {
    const slug = c.req.param('slug')
    return /^[a-z0-9-]+$/i.test(slug)
      ? c.redirect(`${KF_SITE}/updates/${slug.toLowerCase()}`, 301)
      : c.redirect(`${KF_SITE}/?tag=underlay`, 301)
  })

  // The UI's sign-in links point here; the page itself only shows errors (as v1's
  // server.ts). Without this, /login renders a page that redirects to /login.
  app.get('/login', async (c, next) => {
    const { authHandler, config } = setup(c)
    if (!authHandler || c.req.query('error') !== undefined) return next()
    const origin = new URL(config.appUrl).origin
    // Only a path on this site: an open redirect would hand sign-ins to anyone.
    const returnTo = c.req.query('return_to') ?? ''
    // Absolute on our origin: Better Auth rejects relative paths with %-escapes (record URNs).
    const target = /^\/(?![/\\])/.test(returnTo) ? new URL(returnTo, origin) : null
    const callbackURL = target?.origin === origin ? target.href : `${origin}/dashboard`
    const headers = new Headers({
      'content-type': 'application/json',
      cookie: c.req.header('cookie') ?? '',
      origin,
    })
    const res = await authHandler(
      new Request(`${origin}/api/auth/sign-in/oauth2`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          providerId: 'kf-auth',
          callbackURL,
          errorCallbackURL: '/login',
        }),
      }),
    )
    const body = (await res.json().catch(() => null)) as { url?: string } | null
    if (!body?.url) return next()
    // KF Auth's invitation emails come back here with login_hint (the invited address):
    // passed on, it signs a new account straight in (KF's signing-in.md, Invitations).
    const location = new URL(body.url)
    const hint = c.req.query('login_hint')
    if (hint && hint.length <= 254 && !/\s/.test(hint))
      location.searchParams.set('login_hint', hint)
    const redirect = new Response(null, {
      status: 302,
      headers: { location: location.toString() },
    })
    for (const cookie of res.headers.getSetCookie()) redirect.headers.append('set-cookie', cookie)
    return redirect
  })

  // Invitation links once carried ?token=, which every request reads as an API key,
  // so they answered 401. Links already sent move to ?invitation= before that check.
  app.get('/invitations/accept', (c, next) => {
    const token = c.req.query('token')
    if (!token || c.req.query('invitation') !== undefined) return next()
    return c.redirect(`/invitations/accept?invitation=${encodeURIComponent(token)}`)
  })

  app.use('*', async (c, next) => {
    const { ports, config, authenticate, kf } = setup(c)
    c.set('ports', ports)
    c.set('config', config)
    c.set('kf', kf ?? null)
    const page = inProcess.get(c.req.raw) ?? null
    c.set('page', page)
    const cookies: string[] = []
    try {
      c.set(
        'principal',
        page ? page.principal : await authenticate(c.req.raw, ports, (v) => cookies.push(v)),
      )
    } catch (err) {
      if ((err as Error).name !== 'InvalidKeyError') throw err
      return c.json({ error: (err as Error).message, statusCode: 401 }, 401)
    }
    c.set('meter', newMeter())
    await next()
    if (!cookies.length) return
    try {
      for (const v of cookies) c.res.headers.append('set-cookie', v)
    } catch {
      // A response with immutable headers (one fetched from elsewhere): copy it.
      c.res = new Response(c.res.body, c.res)
      for (const v of cookies) c.res.headers.append('set-cookie', v)
    }
  })

  // A session's changes come from this site's own pages; keys are not affected.
  app.use('*', async (c, next) => {
    if (c.var.principal?.scope !== 'session' || SAFE_METHODS.has(c.req.method)) return next()
    const site = c.req.header('sec-fetch-site')
    const origin = c.req.header('origin')
    const own = [new URL(c.var.config.appUrl).origin, new URL(c.req.url).origin]
    if (site ? site === 'same-origin' : !origin || own.includes(origin)) return next()
    return c.json({ error: 'This request must come from the site itself', statusCode: 403 }, 403)
  })

  app.use('*', async (c, next) => {
    await next()
    if (c.var.config?.deployment !== 'staging') return
    try {
      c.res.headers.set('x-robots-tag', 'noindex, nofollow')
    } catch {
      // A response with immutable headers (one fetched from elsewhere): copy it.
      c.res = new Response(c.res.body, c.res)
      c.res.headers.set('x-robots-tag', 'noindex, nofollow')
    }
  })

  // Usage (billing/usage.ts): a collection API call and its response bytes, billed
  // to the collection's owner, plus whatever the route metered. A page's own
  // in-process API calls are part of the page view, which isn't metered.
  app.use('/api/*', async (c, next) => {
    await next()
    const sink = c.var.ports.usage
    if (inProcess.has(c.req.raw) || !sink) return
    const m = c.var.meter
    if (!m.collection) {
      if (m.events.length) sink.record(m.events)
      return
    }
    meter(m, 'api_calls', 1)
    // The call and what the route metered count now, whatever becomes of the body.
    sink.record(m.events.slice())
    const body = c.res.body
    if (!body) return
    // Response bytes are counted as they go out (most responses don't know their
    // length up front), and recorded when the body ends or the client goes away.
    const sent = m.events.length
    let bytes = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      meter(m, 'response_bytes', m.logicalBytes ?? bytes)
      sink.record(m.events.slice(sent))
    }
    const counted = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          bytes += chunk.byteLength
          ctl.enqueue(chunk)
        },
        flush: finish,
        cancel: finish,
      } as Transformer<Uint8Array, Uint8Array>),
    )
    c.res = new Response(counted, c.res)
  })

  // A response about a collection names its id (spec 11.3.1), whichever URL form
  // reached it: requireCollection records the collection once the caller may read it.
  app.use('/api/collections/*', async (c, next) => {
    await next()
    const id = c.var.meter?.collection?.id
    if (!id) return
    try {
      c.res.headers.set('x-underlay-collection', id)
    } catch {
      // A response with immutable headers (one fetched from elsewhere): copy it.
      c.res = new Response(c.res.body, c.res)
      c.res.headers.set('x-underlay-collection', id)
    }
  })

  // Request budgets (lib/limits.ts): API calls, pages and ARK alike. The page
  // renderer's in-process API calls are part of the page view that made them,
  // so they don't count again. KF Auth's events don't count: it sends each one once.
  app.use('*', async (c, next) => {
    const limiter = c.var.ports.rateLimit
    if (!limiter || inProcess.has(c.req.raw) || c.req.method === 'OPTIONS') return next()
    if (c.req.method === 'POST' && c.req.path === KF_WEBHOOK_PATH) return next()
    const p = c.var.principal
    const cost = requestCost(c.req.path)
    const kind = c.req.path.startsWith('/api/') ? 'anon' : 'page'
    const ok = p
      ? await limiter.check('user', p.orgId ?? p.userId, cost)
      : await limiter.check(kind, clientIp(c.req.raw.headers), cost)
    if (ok) return next()
    c.header('Retry-After', '60')
    return c.json({ error: 'Rate limit exceeded', statusCode: 429 }, 429)
  })

  // Crawlers. Staging is kept out of search entirely: every path disallowed, and every
  // response says noindex, so a link to it found elsewhere is not listed either.
  // Elsewhere, pages are open and the API, accounts, and admin are not. The API is closed to
  // crawlers because its calls and bytes are metered to the collection's owner; a fetcher
  // that opens a URL because a person asked it to may read collections there. A robot follows
  // only the group that names it, so that group repeats the rest.
  app.get('/robots.txt', (c) => {
    const closed = [
      'Disallow: /api/',
      'Disallow: /admin',
      'Disallow: /dashboard',
      'Disallow: /settings',
      'Disallow: /login',
      'Disallow: /signup',
    ]
    const body =
      c.var.config.deployment === 'staging'
        ? 'User-agent: *\nDisallow: /\n'
        : [
            '# For AI agents: /llms.txt is the guide to the API. A collection is also plain text at',
            '# /<owner>/<collection>/llms.txt, which any agent may read.',
            '',
            ...USER_FETCHERS.map((name) => `User-agent: ${name}`),
            'Allow: /api/collections',
            ...closed,
            '',
            'User-agent: *',
            ...closed,
            '',
          ].join('\n')
    return c.text(body, 200, { 'cache-control': 'public, max-age=3600' })
  })

  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      version: 2,
      deployment: c.var.config.deployment,
      time: new Date().toISOString(),
    }),
  )

  // The CLI's install script, with this deployment's origin in it.
  app.route('/', cliRoutes())
  app.route('/', arkRoutes())
  // Agent links (web's share panel): a page, budgeted as one above.
  app.route('/', agentRoutes())
  // Before the :owner/:slug routes: /api/collections/assets/:hash would match them.
  app.route('/', recordRoutes())
  app.route('/', linkRoutes())
  app.route('/api/collections', fileRoutes())
  app.route('/api/collections', exportRoutes())
  app.route('/api/collections', pushRoutes())
  app.route('/api/collections', uploadRoutes())
  app.route('/api/collections', commitRoutes())
  app.route('/api/collections', versionRoutes())
  app.route('/api/collections', syncRoutes())
  app.route('/api/collections', webhookRoutes())
  app.route('/', schemaRoutes())
  app.route('/', manageRoutes())
  app.route('/', avatarRoutes())
  app.route('/', useRoutes())
  app.route('/', starRoutes())
  app.route('/', locationRoutes())
  // Before collectionRoutes: /api/accounts/me would match /api/accounts/:slug.
  app.route('/', accountRoutes())
  app.route('/', orgMemberRoutes())
  app.route('/', adminRoutes())
  app.route('/', kfWebhookRoutes())
  app.route('/', cleanupRoutes())
  app.route('/', statsRoutes())
  app.route('/', collectionRoutes())

  /**
   * A page, given this app's API to call in-process: its calls are part of the page view,
   * so they aren't budgeted or metered again. An anonymous visitor's page may come from, and
   * go to, the colo's cache (page-cache.ts).
   */
  const servePage = (
    c: Context<AppEnv>,
    buildId: string | undefined,
    render: (api: (req: Request) => Promise<Response>) => Promise<Response>,
  ) => {
    // Hono throws reading executionCtx where there is none (Node).
    let ctx: ExecutionContext | undefined
    try {
      ctx = c.executionCtx
    } catch {
      ctx = undefined
    }
    const page: PageContext = { principal: c.var.principal, access: new Map() }
    return cachedPage(c, buildId, () =>
      render(async (req) => {
        inProcess.set(req, page)
        return app.fetch(req, c.env, ctx)
      }),
    )
  }

  // Collections as plain text, for agents.
  app.route(
    '/',
    textRoutes((c, page) =>
      servePage(c, setup(c).renderPage?.buildId, (api) =>
        page((path) => api(new Request(new URL(path, c.req.url)))),
      ),
    ),
  )

  // Everything else is a UI page, when the deployment renders one.
  app.get('*', async (c) => {
    const { renderPage } = setup(c)
    if (!renderPage || c.req.path.startsWith('/api/'))
      return c.json({ error: 'Not found', statusCode: 404 }, 404)
    return servePage(c, renderPage.buildId, (api) => renderPage(c.req.raw, api))
  })

  app.notFound((c) => c.json({ error: 'Not found', statusCode: 404 }, 404))
  app.onError((err, c) => {
    // Per-user caps (push/session.ts) are the caller's to fix, not ours.
    if (err.name === 'SessionCapError') {
      c.header('Retry-After', '60')
      return c.json({ error: err.message, statusCode: 429 }, 429)
    }
    // A route or job built on v2's repository reached a v3 collection: not ported yet
    // (v3-deploy-plan.md, Phase 3), so say so rather than fail.
    if (err.name === 'V3CollectionError') {
      return c.json(
        { error: 'Not available for v3 collections yet', code: 'not_on_v3', statusCode: 501 },
        501,
      )
    }
    // Storage cleanup held a write past its patience (cleanup/fence.ts): brief.
    if (err.name === 'StorageBusyError' || err.name === 'FenceError') {
      c.header('Retry-After', '30')
      return c.json({ error: err.message, statusCode: 503 }, 503)
    }
    console.error('[app]', err)
    return c.json({ error: 'Internal error', statusCode: 500 }, 500)
  })

  return app
}

export type App = ReturnType<typeof createApp>
