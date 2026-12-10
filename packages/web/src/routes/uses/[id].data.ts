import type { LoaderFunctionArgs } from 'react-router'

import type { UseView } from '~/components/uses'
import { loaderApi } from '~/lib/fetch-base'

export const handle = {
  title: (_params: Record<string, string>, data?: { use?: UseView }) =>
    `${data?.use?.name ?? 'Use'} · Underlay`,
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const use = await loaderApi(request).json<UseView | null>(
    `/api/uses/${encodeURIComponent(params.id!)}`,
    null,
  )
  if (!use) throw new Response('Not Found', { status: 404 })
  return { use }
}
