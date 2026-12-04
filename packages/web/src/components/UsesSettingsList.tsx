/**
 * The uses list on My uses (personal settings) and Our uses (org settings): each use with
 * what it's for and the collections it uses, a link to edit it, and, for an org's admins, a
 * way to take over one whose maker has left.
 */
import { useState } from 'react'
import { Link, useRevalidator } from 'react-router'

import { Alert, Button, ButtonLink, EmptyState } from '~/components/ui'
import { linkLabel, PrivatePill, UseImage, UsesLine, type UseView } from '~/components/uses'

export default function UsesSettingsList({
  uses,
  newTo,
  showFor,
  claimable = false,
}: {
  uses: UseView[]
  newTo: string
  /** Show which org each is for (My uses). */
  showFor: boolean
  /** Offer Take over on uses whose maker left (Our uses, for admins). */
  claimable?: boolean
}) {
  const revalidator = useRevalidator()
  const [error, setError] = useState<string | null>(null)

  async function claim(id: string) {
    setError(null)
    const res = await fetch(`/api/uses/${id}/claim`, { method: 'POST', credentials: 'include' })
    if (!res.ok) {
      const b = await res.json().catch(() => ({}))
      setError(b.error ?? 'Could not take it over')
      return
    }
    void revalidator.revalidate()
  }

  return (
    <div>
      <div className="mb-3 flex justify-end">
        <ButtonLink to={newTo} size="sm">
          Declare new use
        </ButtonLink>
      </div>
      {error && (
        <Alert variant="error" className="mb-3">
          {error}
        </Alert>
      )}
      {uses.length === 0 ? (
        <EmptyState>None yet.</EmptyState>
      ) : (
        <ul className="border-rule rounded-surface border">
          {uses.map((u) => (
            <li
              key={u.id}
              className="border-rule grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3.5 border-b px-3 py-2.5 last:border-b-0"
            >
              <div className="border-rule rounded-surface relative h-10 w-10 overflow-hidden border">
                <UseImage use={u} sizes="40px" />
              </div>
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <Link
                    to={`/uses/${u.id}`}
                    className="truncate text-sm font-semibold hover:underline"
                  >
                    {u.name}
                  </Link>
                  {!u.public && <PrivatePill />}
                  {u.needsClaim && (
                    <span className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-2 text-[11px] leading-[18px] text-amber-800">
                      Maker left
                    </span>
                  )}
                </div>
                <p className="text-ink-muted truncate text-xs">
                  {u.link && <span className="font-mono">{linkLabel(u.link)} · </span>}
                  {showFor && (u.org ? `For ${u.org.name} · ` : '')}
                  {!showFor && `By ${u.madeBy.name} · `}
                  <UsesLine use={u} />
                </p>
              </div>
              <div className="flex items-center gap-3">
                {claimable && u.needsClaim && (
                  <Button size="sm" variant="secondary" onClick={() => void claim(u.id)}>
                    Take over
                  </Button>
                )}
                {u.canManage && (
                  <Link to={`/uses/${u.id}/edit`} className="text-link text-sm hover:underline">
                    Edit
                  </Link>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
