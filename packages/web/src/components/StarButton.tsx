/**
 * Star or unstar a collection or a use: the person's own list (Starred), nobody else's
 * business, so there's no count. Shown to signed-in people only.
 */
import { useState } from 'react'

import { useAppContext } from '~/lib/app-context'

function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
      className="shrink-0"
    >
      <path d="M12 2.8l2.85 5.78 6.37.93-4.61 4.49 1.09 6.35L12 17.35l-5.7 3 1.09-6.35-4.61-4.49 6.37-.93z" />
    </svg>
  )
}

export default function StarButton({
  path,
  initial,
  label,
}: {
  /** The API path to PUT or DELETE, e.g. /api/uses/<id>/star. */
  path: string
  initial: boolean
  /** What is being starred, for screen readers: "this collection". */
  label: string
}) {
  const { currentUser } = useAppContext()
  const [starred, setStarred] = useState(initial)
  const [busy, setBusy] = useState(false)
  if (!currentUser) return null

  async function toggle() {
    const next = !starred
    setBusy(true)
    setStarred(next)
    const res = await fetch(path, { method: next ? 'PUT' : 'DELETE', credentials: 'include' })
    if (!res.ok) setStarred(!next)
    setBusy(false)
  }

  return (
    <button
      type="button"
      onClick={() => void toggle()}
      disabled={busy}
      aria-pressed={starred}
      aria-label={starred ? `Unstar ${label}` : `Star ${label}`}
      title={starred ? 'In your Starred list' : 'Add to your Starred list'}
      // A quiet text action, like Settings and Edit beside it; the filled star says it's on.
      className={`inline-flex cursor-pointer items-center gap-1.5 transition-colors ${
        starred ? 'text-ink' : 'text-ink-muted hover:text-ink'
      }`}
    >
      <StarIcon filled={starred} />
      {starred ? 'Starred' : 'Star'}
    </button>
  )
}
