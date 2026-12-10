/**
 * Sign-in that comes back: the server's /login takes `return_to`, a path on this site
 * (app.ts), and KF Auth returns there once signed in.
 */

/** The sign-in URL that returns to `path` (a path, with its query). */
export const signInTo = (path: string) =>
  path && path !== '/' ? `/login?return_to=${encodeURIComponent(path)}` : '/login'

/**
 * Where a link that needs an account should go: `path` when signed in, else sign-in that
 * returns to it. `reload` says the link must be a full page load (sign-in leaves the app).
 */
export function signedInHref(path: string, signedIn: boolean): { to: string; reload: boolean } {
  return signedIn ? { to: path, reload: false } : { to: signInTo(path), reload: true }
}
