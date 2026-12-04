import type { LoaderFunctionArgs } from 'react-router'

import type { UseView } from '~/components/uses'
import { requireAuth } from '~/lib/auth-middleware'
import { loaderApi } from '~/lib/fetch-base'

export const middleware = [requireAuth]
export const handle = {
  title: (_params: Record<string, string>, data?: { use?: UseView }) =>
    `Edit ${data?.use?.name ?? 'use'} · Underlay`,
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const use = await loaderApi(request).json<UseView | null>(
    `/api/uses/${encodeURIComponent(params.id!)}`,
    null,
  )
  if (!use || !use.canManage) throw new Response('Not Found', { status: 404 })
  return { use }
}
