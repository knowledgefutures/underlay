import { redirect, type MiddlewareFunction } from 'react-router'

import { fetchContext } from '~/lib/fetch-base'
import { signInTo } from '~/lib/sign-in'

export const requireAuth: MiddlewareFunction = async ({ request }, next) => {
  // A failed context lookup counts as signed out rather than failing the render.
  const { currentUser } = await fetchContext(request)
  if (!currentUser) {
    // Back to this page once signed in (a declare link keeps its collection).
    const url = new URL(request.url)
    throw redirect(signInTo(url.pathname + url.search))
  }
  return next()
}
