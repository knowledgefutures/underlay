/**
 * A use's image from its link: the page's social image (`og:image`, else `twitter:image`),
 * copied into the public assets bucket the way org logos are (lib/avatars.ts), so pages
 * never load it from the use's site.
 *
 * This fetches an arbitrary URL from the server, so each hop is checked like a webhook URL
 * (http or https, no local or private hosts; webhooks.ts validateWebhookUrl), redirects are
 * followed by hand (at most 3, each checked), and the page and the image are capped in
 * time and size. On Workers there is no private network to reach; on Node the deployment's
 * outbound fetch refuses private addresses (Ports.outboundFetch).
 *
 * Runs as a job (`uses.socialImage`) after a use is declared or its link changes, so the
 * form doesn't wait on someone else's site.
 */
import { and, eq, isNull, ne, or } from 'drizzle-orm'

import * as schema from '../db/schema.js'
import { registerJob } from '../jobs.js'
import { deleteOwnedAvatar, sniffRaster } from '../lib/avatars.js'
import type { Ports } from '../ports.js'
import { validateWebhookUrl } from '../webhooks/webhooks.js'

const TIMEOUT_MS = 5_000
const MAX_HOPS = 3
/** The head of a page is near its start; meta tags past this are ignored. */
const MAX_HTML_BYTES = 512 * 1024
export const MAX_SOCIAL_IMAGE_BYTES = 3 * 1024 * 1024
const CACHE_CONTROL = 'public, max-age=31536000, immutable'
const USER_AGENT = 'Underlay-Link-Preview/1.0 (+https://www.underlay.org)'

/** The bucket folder for a use's images: under `avatars/` so /img sizes them (api/images.ts). */
export const useImageFolder = (useId: string) => `avatars/use-${useId}/`
/** The folder id deleteOwnedAvatar and /img take for a use. */
export const useImageOwner = (useId: string) => `use-${useId}`

class Refused extends Error {}

/**
 * Fetch a public http(s) URL, following up to MAX_HOPS redirects, each checked. Plain http
 * is allowed: unlike a webhook, nothing secret is sent.
 */
async function fetchChecked(
  ports: Ports,
  raw: string,
  accept: string,
): Promise<{ res: Response; url: string }> {
  let url = raw
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const check = validateWebhookUrl(url, true)
    if (!check.ok) throw new Refused(check.reason.replace('Webhook URL', 'Link'))
    const target = check.url
    const res = await ports.outboundFetch(target, {
      method: 'GET',
      headers: { accept, 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
    })
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location')
      void res.body?.cancel().catch(() => {})
      if (!next) throw new Refused(`HTTP ${res.status} without a location`)
      url = new URL(next, target).toString()
      continue
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      throw new Refused(`HTTP ${res.status}`)
    }
    return { res, url: target }
  }
  throw new Refused('Too many redirects')
}

/** Up to `max` bytes of a body; more is cut off (`cut`) or refused (`refuse`). */
async function readCapped(
  res: Response,
  max: number,
  over: 'cut' | 'refuse',
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      void reader.cancel().catch(() => {})
      if (over === 'refuse') throw new Refused('Image too large')
      parts.push(value.subarray(0, value.byteLength - (size - max)))
      size = max
      break
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x2F;/gi, '/')

/**
 * The social image a page names in its meta tags, absolute, or null. A plain scan of
 * `<meta>` tags, attribute order free; `og:image:secure_url` and `og:image` win over
 * `twitter:image`.
 */
export function socialImageOf(html: string, pageUrl: string): string | null {
  const found = new Map<string, string>()
  for (const tag of html.match(/<meta\b[^>]{0,2000}>/gi) ?? []) {
    const attrs = new Map<string, string>()
    for (const m of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs.set(m[1]!.toLowerCase(), decodeEntities(m[3] ?? m[4] ?? m[5] ?? ''))
    }
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase()
    const content = attrs.get('content')?.trim()
    if (content && !found.has(key)) found.set(key, content)
  }
  for (const key of ['og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image']) {
    const v = found.get(key)
    if (!v) continue
    try {
      const u = new URL(v, pageUrl)
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString()
    } catch {
      // Not a URL: try the next tag.
    }
  }
  return null
}

/** Fetch the link's social image and store it; null when there is none or it can't be had. */
async function fetchSocialImage(ports: Ports, useId: string, link: string): Promise<string | null> {
  const assets = ports.publicAssets
  if (!assets) return null
  const { res: page, url: pageUrl } = await fetchChecked(
    ports,
    link,
    'text/html,application/xhtml+xml',
  )
  const type = page.headers.get('content-type') ?? ''
  if (!/html/i.test(type)) {
    void page.body?.cancel().catch(() => {})
    return null
  }
  const html = new TextDecoder().decode(await readCapped(page, MAX_HTML_BYTES, 'cut'))
  const imageUrl = socialImageOf(html, pageUrl)
  if (!imageUrl) return null
  const { res: img } = await fetchChecked(ports, imageUrl, 'image/*')
  const bytes = await readCapped(img, MAX_SOCIAL_IMAGE_BYTES, 'refuse')
  const raster = sniffRaster(bytes)
  if (!raster) return null
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hash = [...digest].map((v) => v.toString(16).padStart(2, '0')).join('')
  const key = `${useImageFolder(useId)}link-${hash}.${raster.ext}`
  await assets.store.put(key, bytes, { contentType: raster.type, cacheControl: CACHE_CONTROL })
  return `${assets.baseUrl}/${key}`
}

/**
 * Look for the use's link's social image and keep it, unless someone uploaded one since.
 * Records when it looked, found or not.
 */
export async function refreshSocialImage(ports: Ports, useId: string): Promise<void> {
  const { db } = ports
  const [u] = await db.select().from(schema.uses).where(eq(schema.uses.id, useId)).limit(1)
  if (!u || !u.link) return
  let url: string | null = null
  try {
    url = await fetchSocialImage(ports, u.id, u.link)
  } catch (err) {
    if (!(err instanceof Refused) && !(err instanceof Error && /abort|timeout/i.test(err.name)))
      console.error(`[uses] Social image for ${useId} failed:`, err)
  }
  // Only if the link is still the one fetched and nobody uploaded an image meanwhile.
  const changed = await db
    .update(schema.uses)
    .set({
      socialImageCheckedAt: new Date(),
      ...(url ? { imageUrl: url, imageSource: 'link' as const } : {}),
    })
    .where(
      and(
        eq(schema.uses.id, u.id),
        eq(schema.uses.link, u.link),
        or(isNull(schema.uses.imageSource), ne(schema.uses.imageSource, 'upload')),
      ),
    )
    .returning({ id: schema.uses.id })
  const assets = ports.publicAssets
  if (!assets || !url) return
  if (changed.length === 0) {
    await deleteOwnedAvatar(assets, useImageOwner(u.id), url)
  } else if (u.imageUrl && u.imageUrl !== url) {
    await deleteOwnedAvatar(assets, useImageOwner(u.id), u.imageUrl)
  }
}

registerJob('uses.socialImage', async (job, ports) => refreshSocialImage(ports, String(job.useId)))
