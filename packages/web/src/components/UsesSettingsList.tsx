/**
 * The uses list on My uses (personal settings) and Our uses (org settings): each use with
 * what it's for and the collections it uses, and a link to edit it.
 */
import { Link } from 'react-router'

import { ButtonLink, EmptyState } from '~/components/ui'
import { linkLabel, PrivatePill, UseImage, UsesLine, type UseView } from '~/components/uses'

export default function UsesSettingsList({
  uses,
  newTo,
  showFor,
}: {
  uses: UseView[]
  newTo: string
  /** Show which org each is for (My uses). */
  showFor: boolean
}) {
  return (
    <div>
      <div className="mb-3 flex justify-end">
        <ButtonLink to={newTo} size="sm">
          Declare new use
        </ButtonLink>
      </div>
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
                </div>
                <p className="text-ink-muted truncate text-xs">
                  {u.link && <span className="font-mono">{linkLabel(u.link)} · </span>}
                  {showFor && (u.org ? `${u.org.name} · ` : '')}
                  {!showFor && `Declared by ${u.madeBy.name} · `}
                  <UsesLine use={u} />
                </p>
              </div>
              <div className="flex items-center gap-3">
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
