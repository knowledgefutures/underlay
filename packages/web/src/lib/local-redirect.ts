/** A loader redirect as a path on this site, or the home page when it is anything else. */
export function localRedirect(location: string): string {
  const base = 'http://underlay.internal'
  if (!location.startsWith('/') || !URL.canParse(location, base)) return '/'
  const url = new URL(location, base)
  if (url.origin !== base || url.pathname.startsWith('//')) return '/'
  return url.pathname + url.search + url.hash
}
