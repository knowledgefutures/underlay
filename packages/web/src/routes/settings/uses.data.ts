import type { LoaderFunctionArgs } from 'react-router'

import type { UseView } from '~/components/uses'
import { requireAuth } from '~/lib/auth-middleware'
import { loaderApi } from '~/lib/fetch-base'

export const middleware = [requireAuth]
export const handle = { title: 'My uses · Underlay' }

export async function loader({ request }: LoaderFunctionArgs) {
  const { uses } = await loaderApi(request).json<{ uses: UseView[] }>('/api/uses', { uses: [] })
  return { uses }
}
