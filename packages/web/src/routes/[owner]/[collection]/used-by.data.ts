import type { LoaderFunctionArgs } from 'react-router'

import { loaderApi } from '~/lib/fetch-base'

export const handle = {
  title: (params: Record<string, string>) =>
    `Used by — ${params.owner}/${params.collection} · Underlay`,
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const api = loaderApi(request, { share: true })
  const prefix = `/api/collections/${params.owner}/${params.collection}`
  const [data, usedBy] = await Promise.all([
    api.json(prefix, null),
    api.json<{ uses: unknown[] }>(`${prefix}/used-by`, { uses: [] }),
  ])
  if (!data) throw new Response('Not Found', { status: 404 })
  return { data, uses: usedBy.uses }
}
