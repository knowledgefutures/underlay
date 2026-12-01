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

  const [account, collections, members, activity, usedBy] = await Promise.all([
    api.json(`/api/accounts/${owner}`, null),
    api.json<OrgCollection[]>(`/api/accounts/${owner}/collections`, []),
    api.json(`/api/accounts/${owner}/members`, []),
    api.json(`/api/accounts/${owner}/activity?limit=20`, []),
    api.json<{ uses: UseView[]; pinned: string[] }>(`/api/accounts/${owner}/used-by`, {
      uses: [],
      pinned: [],
    }),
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
