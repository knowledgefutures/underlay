import type { LoaderFunctionArgs } from 'react-router'

import type { PickedCollection } from '~/components/UseForm'
import { requireAuth } from '~/lib/auth-middleware'
import { loaderApi } from '~/lib/fetch-base'

export const middleware = [requireAuth]
export const handle = { title: 'Declare new use · Underlay' }

/**
 * `?collection=owner/slug` fills the collection in (Use this collection); `?for=org` the Owner
 * field; `?from=org` offers that org's collections as a checklist (its page's Declare new use).
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url)
  const named = url.searchParams.get('collection')
  const collections: PickedCollection[] = []
  const [owner, slug] = named?.split('/') ?? []
  if (owner && slug) {
    const c = await loaderApi(request).json<{
      ownerSlug: string
      slug: string
      name: string
      public: boolean
    } | null>(`/api/collections/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`, null)
    if (c)
      collections.push({
        key: `${c.ownerSlug}/${c.slug}`,
        name: c.name,
        public: c.public,
        major: false,
        minor: false,
        patch: false,
      })
  }
  // The org's collections the person can read, to tick.
  let offered: {
    org: { slug: string; name: string }
    collections: PickedCollection[]
  } | null = null
  const from = url.searchParams.get('from')
  if (from) {
    const api = loaderApi(request)
    const [org, list] = await Promise.all([
      api.json<{ slug: string; displayName: string } | null>(
        `/api/accounts/${encodeURIComponent(from)}`,
        null,
      ),
      api.json<{ slug: string; name: string; public: boolean }[]>(
        `/api/accounts/${encodeURIComponent(from)}/collections`,
        [],
      ),
    ])
    if (org && list.length)
      offered = {
        org: { slug: org.slug, name: org.displayName },
        collections: list
          .map((c) => ({
            key: `${org.slug}/${c.slug}`,
            name: c.name,
            public: c.public,
            major: false,
            minor: false,
            patch: false,
          }))
          .sort((a, b) => (a.name ?? a.key).localeCompare(b.name ?? b.key)),
      }
  }
  return { collections, forOrg: url.searchParams.get('for'), offered }
}
