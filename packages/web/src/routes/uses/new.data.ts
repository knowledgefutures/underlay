import type { LoaderFunctionArgs } from 'react-router'

import type { PickedCollection } from '~/components/UseForm'
import { requireAuth } from '~/lib/auth-middleware'
import { loaderApi } from '~/lib/fetch-base'

export const middleware = [requireAuth]
export const handle = { title: 'Declare new use · Underlay' }

/** `?collection=owner/slug` fills the collection in (Use this collection); `?for=org` the For field. */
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
  return { collections, forOrg: url.searchParams.get('for') }
}
