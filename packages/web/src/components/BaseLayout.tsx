import { Link, useLocation } from 'react-router'

import CreateMenu from '~/components/CreateMenu'
import NavMenu from '~/components/NavMenu'
import UserMenu from '~/components/UserMenu'
import { useAppContext } from '~/lib/app-context'
import { UNDERLAY_UPDATES_URL } from '~/lib/kf-updates'
import { signInTo } from '~/lib/sign-in'

export default function BaseLayout({
  children,
  tinted = false,
  flushFooter = false,
}: {
  children: React.ReactNode
  /** The header takes the darker tint and no rule, to run into a hero of the same color. */
  tinted?: boolean
  /** No space above the footer, for a page whose last section is a full-width band. */
  flushFooter?: boolean
}) {
  const { currentUser } = useAppContext()
  const location = useLocation()
  const isSteward = currentUser?.kfRole === 'admin'

  return (
    <div className="flex min-h-screen flex-col">
      <header className={tinted ? 'bg-parchment-dark' : 'border-rule border-b'}>
        <nav className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
          <Link to="/" className="flex shrink-0 items-center gap-2.5 no-underline">
            <img src="/logoLight.svg" alt="Underlay" className="h-6" />
            <span className="text-ink text-base font-semibold tracking-tight">Underlay</span>
          </Link>
          <div className="text-ink-muted flex items-center gap-4 text-sm sm:gap-5">
            <Link to="/explore" className="hover:text-ink hidden transition-colors sm:inline">
              Explore
            </Link>
            <Link to="/docs" className="hover:text-ink hidden transition-colors sm:inline">
              Docs
            </Link>
            <a
              href={UNDERLAY_UPDATES_URL}
              className="hover:text-ink hidden transition-colors sm:inline"
            >
              Updates
            </a>
            <NavMenu />
            {currentUser ? (
              <>
                <CreateMenu />
                <UserMenu
                  displayName={currentUser.displayName}
                  avatarUrl={currentUser.avatarUrl}
                  orgs={currentUser.orgs ?? []}
                  isSteward={isSteward}
                />
              </>
            ) : (
              <a
                href={signInTo(location.pathname + location.search)}
                className="hover:text-ink whitespace-nowrap transition-colors"
              >
                Log in
              </a>
            )}
          </div>
        </nav>
      </header>

      <main className="flex-1">{children}</main>

      <footer className={`border-rule border-t ${flushFooter ? '' : 'mt-16'}`}>
        <div className="text-ink-muted mx-auto flex max-w-5xl items-center justify-between px-4 py-6 text-xs">
          <div className="flex items-center gap-1.5">
            <span>&copy; {new Date().getFullYear()}</span>
            <a href="https://www.knowledgefutures.org" className="hover:text-ink underline">
              Knowledge Futures
            </a>
          </div>
          <div className="flex items-center gap-3">
            <a href="/report" className="hover:text-ink underline">
              Report content
            </a>
            <a
              href="https://github.com/knowledgefutures/underlay"
              className="hover:text-ink underline"
            >
              GitHub
            </a>
          </div>
        </div>
      </footer>
    </div>
  )
}
