import type { LoaderFunctionArgs } from 'react-router'

import type { OrgCollection } from '~/components/org-page'
import type { UseView } from '~/components/uses'
import { loaderApi } from '~/lib/fetch-base'

export const handle = {
  title: (params: Record<string, string>) => `${params.owner} · Underlay`,
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const api = loaderApi(request)
  const owner = params.owner!
  // The Used by tab lists every use; every other tab shows only the pins and a count.
  const usedByTab = new URL(request.url).searchParams.get('tab') === 'used-by'

  const [account, collections, members, activity, usedBy] = await Promise.all([
    api.json(`/api/accounts/${owner}`, null),
    api.json<OrgCollection[]>(`/api/accounts/${owner}/collections`, []),
    api.json(`/api/accounts/${owner}/members`, []),
    api.json(`/api/accounts/${owner}/activity?limit=20`, []),
    api.json<{ count: number; uses: UseView[]; pinned: string[] }>(
      `/api/accounts/${owner}/used-by${usedByTab ? '' : '?only=pinned'}`,
      { count: 0, uses: [], pinned: [] },
    ),
  ])
  if (!account) throw new Response('Not Found', { status: 404 })

  return {
    account,
    collections,
    members,
    activity,
    usedBy,
    origin: new URL(request.url).origin,
  }
}
