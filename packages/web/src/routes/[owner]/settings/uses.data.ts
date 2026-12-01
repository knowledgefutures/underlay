import type { LoaderFunctionArgs } from 'react-router'

import type { UseView } from '~/components/uses'
import { requireAuth } from '~/lib/auth-middleware'
import { loaderApi } from '~/lib/fetch-base'

export const middleware = [requireAuth]
export const handle = {
  title: (params: Record<string, string>) => `Our uses — ${params.owner} · Underlay`,
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const { uses } = await loaderApi(request).json<{ uses: UseView[] }>(
    `/api/accounts/${params.owner}/uses`,
    { uses: [] },
  )
  return { uses }
}
