/**
 * Plain-text pages for AI agents and other readers without a browser:
 *
 *   GET /:owner/:slug/llms.txt              a collection: what it holds, how to read it, README
 *   GET /:owner/:slug/records.txt           its records, one JSON object per line
 *       ?type= (one type), ?cursor= (from the page before)
 *   GET /:owner/:slug/v/:n/llms.txt, /:owner/:slug/v/:n/records.txt    the same at a version
 *
 * They sit beside the UI's pages, not under /api/, because robots.txt keeps crawlers off
 * the API and many agents follow it. An agent's fetch tool often opens only URLs it has
 * been shown, so every page spells out the next ones in full rather than as patterns.
 *
 * A text page is a page: it reads through the API in-process as the UI's renderer does
 * (access, privacy, and the denylist are the API's), spends the page budget, isn't metered,
 * and is kept in the anonymous page cache (page-cache.ts). Each is a fixed few calls and at
 * most RECORDS_LIMIT records, whatever the collection's size.
 */
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { encodeCursor } from './versions.js'

/** Records read for one page, and about how many characters of them it shows. */
const RECORDS_LIMIT = 100
const RECORDS_CHARS = 60_000
/** A collection's page carries its records too when they all fit in this. */
const INLINE_CHARS = 40_000
/** Past this many records, paging is for a look: readers are sent to the bulk routes. */
const LARGE = 10_000
const README_CHARS = 40_000
const TYPES_CHARS = 30_000
const DESCRIPTION_CHARS = 300

type Json = Record<string, unknown>
type Api = (path: string) => Promise<Response>

interface Collection {
  slug: string
  name: string
  description: string | null
  ownerSlug: string
  ownerName: string
  public: boolean
  ark: string | null
  head: { semver: string } | null
}
interface Version {
  semver: string
  hash: string
  message: string | null
  recordCount: number
  assetCount: number
  createdAt: string
  ark: string | null
  metadata: Json | null
  typeCounts: Record<string, number>
  schemas: Record<string, unknown>
}
interface Rec {
  id: string
  type: string
  data: unknown
  hash: string
  private?: true
}
interface RecordsPage {
  records: Rec[]
  pagination: { hasMore: boolean; nextCursor: string | null; total: number }
}

const object = (v: unknown): Json | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
/** On one line, and no longer than `max`. */
const line = (s: string, max = Infinity) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max).trimEnd()}…` : one
}
const n = (v: number) => v.toLocaleString('en-US')
const plural = (v: number, one: string) => `${n(v)} ${one}${v === 1 ? '' : 's'}`

/** A property's type in a few words: `string`, `array of object (name, url)`, `one of "a", "b"`. */
function typeWords(schema: unknown, depth = 0): string {
  const s = object(schema)
  if (!s) return 'any'
  if (typeof s.$ref === 'string') return s.$ref.split('/').pop() || 'any'
  if ('const' in s) return JSON.stringify(s.const)
  if (Array.isArray(s.enum)) {
    const shown = s.enum.slice(0, 12).map((v) => JSON.stringify(v))
    return `one of ${shown.join(', ')}${s.enum.length > shown.length ? ', …' : ''}`
  }
  const type = Array.isArray(s.type) ? s.type.join(' or ') : text(s.type)
  if (type === 'array' && s.items && depth < 2) return `array of ${typeWords(s.items, depth + 1)}`
  const keys = type === 'object' ? Object.keys(object(s.properties) ?? {}) : []
  if (keys.length)
    return `object (${line(keys.slice(0, 12).join(', '), 200)}${keys.length > 12 ? ', …' : ''})`
  if (type) return text(s.format) ? `${type} (${line(String(s.format), 40)})` : type
  const any = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null
  if (any && depth < 2)
    return [...new Set(any.slice(0, 6).map((x) => typeWords(x, depth + 1)))].join(' or ')
  // allOf: usually a $ref with something beside it. The first part that says a type.
  if (Array.isArray(s.allOf) && depth < 2)
    return s.allOf.map((x) => typeWords(x, depth + 1)).find((w) => w !== 'any') ?? 'any'
  return 'any'
}

/** A type's section: what it is, and its fields from the schema's top level. */
function typeSection(slug: string, count: number, schema: unknown, url: string): string {
  const s = object(schema)
  const out = [`### ${slug} (${plural(count, 'record')})`, '']
  const about = text(s?.description)
  if (about) out.push(line(about, DESCRIPTION_CHARS * 2), '')
  if (count > 0) out.push(`Records: ${url}`, '')
  const required = new Set(Array.isArray(s?.required) ? s.required : [])
  for (const [name, p] of Object.entries(object(s?.properties) ?? {})) {
    const words = text(object(p)?.description)
    out.push(
      `- ${name}: ${line(typeWords(p), 400)}${required.has(name) ? ', required' : ''}` +
        (words ? `. ${line(words, DESCRIPTION_CHARS)}` : ''),
    )
  }
  return out.join('\n').trimEnd()
}

/** URLs of a collection, at a version. Page URLs write semver without the "v". */
function urls(origin: string, owner: string, slug: string, semver: string) {
  const e = encodeURIComponent
  const base = `${origin}/${e(owner)}/${e(slug)}`
  const at = `${base}/v/${e(semver.replace(/^v/, ''))}`
  return {
    base,
    at,
    api: `${origin}/api/collections/${e(owner)}/${e(slug)}`,
    record: (r: { type: string; id: string }) => `${at}/records/${e(r.type)}/${e(r.id)}`,
    records: (q: { type?: string | undefined; cursor?: string } = {}) => {
      const params = new URLSearchParams()
      if (q.type) params.set('type', q.type)
      if (q.cursor) params.set('cursor', q.cursor)
      const s = params.toString()
      return `${at}/records.txt${s ? `?${s}` : ''}`
    },
  }
}
type Urls = ReturnType<typeof urls>

/**
 * A page's records as lines, up to `max` characters, and the last one shown when that cut
 * the page short. A record too long for any page is named, not shown.
 */
function recordLines(records: Rec[], u: Urls, max: number): { lines: string[]; cutAt?: Rec } {
  const lines: string[] = []
  let chars = 0
  let last: Rec | undefined
  for (const r of records) {
    const url = u.record(r)
    let s = JSON.stringify({ ...r, url })
    if (s.length > max)
      s = JSON.stringify({
        id: r.id,
        type: r.type,
        hash: r.hash,
        url,
        omitted: `This record is ${n(s.length)} characters long. Read it at its url.`,
      })
    if (last && chars + s.length > max) return { lines, cutAt: last }
    lines.push(s)
    chars += s.length
    last = r
  }
  return { lines }
}

const LINE_NOTE =
  "One JSON object per line. `data` is the record itself; `hash` is its content hash (a link to it from another record is `ul:rec:<hash>`); `url` is the record's own page at this version, for citing."

/** Fetched with ?token= (a share link): the links below need it too. */
const tokenNote = (c: Context<AppEnv>) =>
  c.req.query('token') === undefined
    ? []
    : [
        'You opened this page with a share token. Add the same `token` query parameter to each Underlay URL below, and leave it out of anything you cite.',
        '',
      ]

function reply(c: Context<AppEnv>, body: string, status = 200): Response {
  return new Response(body.endsWith('\n') ? body : `${body}\n`, {
    status,
    headers: {
      // text/plain, not text/markdown: every fetch tool reads it, and a browser shows it.
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      // The UI's pages are what search engines should list.
      'x-robots-tag': 'noindex',
      ...(c.var.principal ? { 'cache-control': 'private, no-store' } : {}),
    },
  })
}

/** An API refusal, as text: its status, and when to come back. */
async function refused(c: Context<AppEnv>, res: Response): Promise<Response> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null
  const out = reply(c, text(body?.error) ?? 'This page could not be read.', res.status)
  const retry = res.headers.get('retry-after')
  if (retry) out.headers.set('retry-after', retry)
  return out
}

/** The configured origin when it names this host: behind a proxy the request may say http. */
function originOf(c: Context<AppEnv>): string {
  const req = new URL(c.req.url)
  const app = new URL(c.var.config.appUrl)
  return req.host === app.host ? app.origin : req.origin
}

/** GET /:owner/:slug[/v/:n]/llms.txt */
async function collectionText(c: Context<AppEnv>, api: Api): Promise<Response> {
  const e = encodeURIComponent
  const path = `/api/collections/${e(c.req.param('owner')!)}/${e(c.req.param('slug')!)}`
  const res = await api(path)
  if (!res.ok) return refused(c, res)
  const col = (await res.json()) as Collection
  const origin = originOf(c)
  const title = `# ${col.ownerSlug}/${col.slug}`
  const asked = c.req.param('n')
  if (!asked && !col.head)
    return reply(
      c,
      [
        title,
        '',
        `${line(col.description ?? col.name)}`,
        '',
        'This collection has no versions yet, so there is nothing to read.',
        '',
        `Underlay API guide: ${origin}/llms.txt`,
      ].join('\n'),
    )

  const vres = await api(`${path}/versions/${e(asked ?? col.head!.semver)}`)
  if (!vres.ok) return refused(c, vres)
  const v = (await vres.json()) as Version
  const u = urls(origin, col.ownerSlug, col.slug, v.semver)
  const meta = v.metadata ?? {}
  const latest = col.head?.semver === v.semver
  const types = Object.keys(v.schemas).sort()

  const out: string[] = [title, '']
  const description = text(meta.description) ?? col.description
  if (description) out.push(line(description), '')
  out.push(...tokenNote(c))
  out.push(
    `- Published by: ${line(col.ownerName)} (${origin}/${e(col.ownerSlug)})`,
    `- Version: ${v.semver}${latest ? ', the latest' : ` (the latest is ${col.head?.semver}: ${u.base}/llms.txt)`}, published ${String(v.createdAt).slice(0, 10)}`,
    `- Contents: ${plural(v.recordCount, 'record')} of ${plural(types.length, 'type')}, ${plural(v.assetCount, 'asset')}`,
  )
  const license = text(meta.license)
  if (license) out.push(`- License: ${line(license, 300)}`)
  if (!col.public) out.push('- Private: only people with access can open these URLs')
  out.push(`- Web page: ${latest ? u.base : u.at}`, `- To cite this version: ${v.ark ?? u.at}`, '')

  // A small collection's records come with it: one fetch reads all of it.
  let inline: string[] = []
  if (v.recordCount > 0 && v.recordCount <= RECORDS_LIMIT) {
    const r = await api(`${path}/versions/${e(v.semver)}/records?limit=${RECORDS_LIMIT}`)
    const page = r.ok ? ((await r.json()) as RecordsPage) : null
    if (page && !page.pagination.hasMore) {
      const { lines, cutAt } = recordLines(page.records, u, INLINE_CHARS)
      if (!cutAt) inline = lines
    }
  }

  out.push('## Reading the records', '')
  if (inline.length)
    out.push('All of this version\'s records are at the end of this page, under "All records".', '')
  const json = [
    `- All records, streamed as NDJSON: ${u.api}/versions/${v.semver}/records.ndjson (\`?type=\` for one type)`,
    `- All records, as gzip: ${u.api}/versions/${v.semver}/records.ndjson.gz`,
    `- A page of records: ${u.api}/versions/${v.semver}/records`,
    `- Schemas in full: ${u.api}/versions/${v.semver}`,
  ]
  const noKey = col.public ? ' (no key needed)' : ''
  if (v.recordCount === 0) out.push('This version has no records.', '')
  else if (v.recordCount > LARGE)
    out.push(
      `This is a large collection: do not page through all of it. Choose by what you need.`,
      '',
      `To see what it holds, read the first page of a type, linked under Types below. For a sample across types: ${u.records()}`,
      '',
      `To read a record whose type and id you know: ${u.at}/records/<type>/<id> (percent-encode both)`,
      '',
      `To read all of it, use a program and the API${noKey}, or the Underlay CLI (${origin}/docs/cli):`,
      '',
      ...json,
      '',
      'Records can be filtered by type only. To find records by what they contain, download the type and search it there.',
      '',
    )
  else
    out.push(
      `As plain text, with full values, a page at a time: ${u.records()}`,
      '',
      `Each page ends with the URL of the next. The same data as JSON, for programs${noKey}:`,
      '',
      ...json,
      '',
      'If your fetch tool refuses the /api/ URLs, use the plain-text ones. They hold the same records.',
      '',
    )
  out.push(
    `Versions never change: a URL with a version in it always gives the same data. All versions: ${u.base}/versions`,
    '',
    `Paging, single records, assets, comparing versions, and writing: ${origin}/llms.txt`,
    '',
  )

  if (types.length) {
    out.push('## Types', '')
    let chars = 0
    const rest: string[] = []
    for (const t of types) {
      const s = typeSection(t, v.typeCounts[t] ?? 0, v.schemas[t], u.records({ type: t }))
      if (chars > 0 && chars + s.length > TYPES_CHARS) rest.push(t)
      else {
        out.push(s, '')
        chars += s.length
      }
    }
    if (rest.length) {
      const shown = rest.slice(0, 200).join(', ')
      out.push(
        `${plural(rest.length, 'more type')}: ${line(shown, 8000)}. Their fields are in the schemas URL above.`,
        '',
      )
    }
  }

  const readme = typeof meta.readme === 'string' ? meta.readme.trim() : ''
  if (readme) {
    out.push(
      '## README',
      '',
      `Written by the collection's publisher.`,
      '',
      '---',
      '',
      readme.slice(0, README_CHARS),
      '',
    )
    if (readme.length > README_CHARS) out.push(`(Cut short. The rest is at ${u.at})`, '')
    out.push('---', '')
  }

  if (inline.length) out.push('## All records', '', LINE_NOTE, '', ...inline, '')
  return reply(c, out.join('\n').trimEnd())
}

/** GET /:owner/:slug[/v/:n]/records.txt */
async function recordsText(c: Context<AppEnv>, api: Api): Promise<Response> {
  const e = encodeURIComponent
  const owner = c.req.param('owner')!
  const slug = c.req.param('slug')!
  const path = `/api/collections/${e(owner)}/${e(slug)}`
  const vres = await api(`${path}/versions/${e(c.req.param('n') ?? 'latest')}`)
  if (!vres.ok) return refused(c, vres)
  const v = (await vres.json()) as Version
  const u = urls(originOf(c), owner, slug, v.semver)
  const type = c.req.query('type') || undefined
  const cursor = c.req.query('cursor') || undefined

  const q = new URLSearchParams({ limit: String(RECORDS_LIMIT) })
  if (type) q.set('type', type)
  if (cursor) q.set('cursor', cursor)
  // The version by its semver: "latest" may move between the two calls.
  const res = await api(`${path}/versions/${e(v.semver)}/records?${q}`)
  if (!res.ok) return refused(c, res)
  const { records, pagination } = (await res.json()) as RecordsPage
  const { lines, cutAt } = recordLines(records, u, RECORDS_CHARS)
  const next = cutAt ? encodeCursor(cutAt.type, cutAt.id) : pagination.nextCursor

  const out = [
    `# Records of ${owner}/${slug} ${v.semver}${type ? `, type ${line(type, 200)}` : ''}`,
    '',
    ...tokenNote(c),
    `About this collection, its types, and their fields: ${u.at}/llms.txt`,
    '',
  ]
  if (lines.length === 0) {
    const types = Object.keys(v.typeCounts)
    out.push(
      cursor ? 'No more records.' : 'No records.',
      ...(type && !types.includes(type) && types.length
        ? [
            '',
            'Types in this version:',
            '',
            ...types.map((t) => `- ${t}: ${u.records({ type: t })}`),
          ]
        : []),
    )
    return reply(c, out.join('\n'))
  }
  out.push(
    `${plural(lines.length, 'record')} on this page, of ${n(pagination.total)}. ${LINE_NOTE}`,
    '',
    ...((type ? (v.typeCounts[type] ?? 0) : v.recordCount) > LARGE
      ? [
          `This is a sample of a large set: do not page through all of it. For one record or all of them, see ${u.at}/llms.txt`,
          '',
        ]
      : []),
    ...lines,
    '',
    next ? `Next page: ${u.records({ type, cursor: next })}` : 'End of records.',
  )
  return reply(c, out.join('\n'))
}

/** `serve` runs a page with the API in-process, through the anonymous page cache (app.ts). */
export function textRoutes(
  serve: (c: Context<AppEnv>, page: (api: Api) => Promise<Response>) => Promise<Response>,
) {
  const app = new Hono<AppEnv>()
  for (const at of ['/:owner/:slug', '/:owner/:slug/v/:n']) {
    app.get(`${at}/llms.txt`, (c, next) =>
      c.req.path.startsWith('/api/') ? next() : serve(c, (api) => collectionText(c, api)),
    )
    app.get(`${at}/records.txt`, (c, next) =>
      c.req.path.startsWith('/api/') ? next() : serve(c, (api) => recordsText(c, api)),
    )
  }
  return app
}
