import type { LoaderFunctionArgs } from 'react-router'

import type { UseView } from '~/components/uses'
import { requireAuth } from '~/lib/auth-middleware'
import { loaderApi } from '~/lib/fetch-base'

export const middleware = [requireAuth]
export const handle = { title: 'Starred · Underlay' }

export interface StarredCollection {
  owner: string
  ownerName: string
  slug: string
  name: string
  public: boolean
  description: string | null
  latestVersion: string | null
  recordCount: number | null
  lastPushAt: string | null
}

export async function loader({ request }: LoaderFunctionArgs) {
  return loaderApi(request).json<{ collections: StarredCollection[]; uses: UseView[] }>(
    '/api/stars',
    { collections: [], uses: [] },
  )
}
