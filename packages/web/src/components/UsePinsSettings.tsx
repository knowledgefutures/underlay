/**
 * Org settings › Page: Pinned under Used by. Any use the org's page lists (other people's
 * included, its own private ones too), in the order the sidebar shows them. Drag a row to
 * move it, or use Up and Down.
 */
import { useState } from 'react'

import { Alert, Button, Select } from '~/components/ui'
import { linkLabel, PrivatePill, UseImage, type UseView } from '~/components/uses'

/** The server's MAX_PINNED_USES. */
const MAX_PINS = 8

export default function UsePinsSettings({
  owner,
  uses,
  initial,
}: {
  owner: string
  /** Everything the org's Used by lists, as its members see it. */
  uses: UseView[]
  initial: string[]
}) {
  const byId = new Map(uses.map((u) => [u.id, u]))
  const [pins, setPins] = useState(initial.filter((id) => byId.has(id)))
  const [dragging, setDragging] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  // A hidden use can't be pinned.
  const unpinned = uses.filter((u) => !pins.includes(u.id) && !u.hidden)

  const move = (from: number, to: number) =>
    setPins((p) => {
      if (to < 0 || to >= p.length || from === to) return p
      const next = [...p]
      const [id] = next.splice(from, 1)
      next.splice(to, 0, id!)
      return next
    })

  async function save() {
    setSaving(true)
    setMessage(null)
    const res = await fetch(`/api/accounts/${owner}/pinned-uses`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: pins }),
    })
    const body = await res.json().catch(() => ({}))
    setSaving(false)
    setMessage(
      res.ok
        ? { ok: true, text: 'Pins saved.' }
        : { ok: false, text: body.error ?? 'Could not save' },
    )
  }

  return (
    <section id="pinned-uses" className="border-rule mt-10 border-t pt-8">
      <h2 className="mb-1 text-sm font-medium">Pinned under Used by</h2>
      <p className="text-ink-muted mb-3 text-xs">
        Up to {MAX_PINS}, shown as rows in the page's sidebar. Private ones show only to members.
        Drag to reorder.
      </p>
      {uses.length === 0 ? (
        <p className="text-ink-muted text-sm">
          Nothing is listed as built using these collections yet.
        </p>
      ) : (
        <>
          {pins.length > 0 && (
            <ol className="border-rule rounded-surface mb-3 border">
              {pins.map((id, i) => {
                const u = byId.get(id)!
                return (
                  <li
                    key={id}
                    draggable
                    onDragStart={() => setDragging(i)}
                    onDragOver={(e) => {
                      e.preventDefault()
                      if (dragging !== null && dragging !== i) {
                        move(dragging, i)
                        setDragging(i)
                      }
                    }}
                    onDragEnd={() => setDragging(null)}
                    className={`border-rule grid grid-cols-[14px_36px_minmax(0,1fr)_auto] items-center gap-3 border-b px-3 py-2 last:border-b-0 ${
                      dragging === i ? 'bg-parchment-dark' : ''
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="text-ink-muted cursor-grab text-sm tracking-[-2px]"
                    >
                      ⋮⋮
                    </span>
                    <div className="border-rule rounded-surface relative h-9 w-9 overflow-hidden border">
                      <UseImage use={u} sizes="36px" letter="text-sm" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-baseline gap-2">
                        <span className="truncate text-sm font-medium">{u.name}</span>
                        {!u.public && <PrivatePill />}
                      </div>
                      <p className="text-ink-muted truncate text-xs">
                        {u.link ? <span className="font-mono">{linkLabel(u.link)}</span> : null}
                        {u.org?.slug !== owner &&
                          ` ${u.link ? '· ' : ''}${u.org?.name ?? u.madeBy.name}`}
                      </p>
                    </div>
                    <span className="flex items-center">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={i === 0}
                        onClick={() => move(i, i - 1)}
                        aria-label={`Move ${u.name} up`}
                      >
                        Up
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={i === pins.length - 1}
                        onClick={() => move(i, i + 1)}
                        aria-label={`Move ${u.name} down`}
                        className="ml-2"
                      >
                        Down
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setPins((p) => p.filter((x) => x !== id))}
                        aria-label={`Unpin ${u.name}`}
                        className="ml-2"
                      >
                        Unpin
                      </Button>
                    </span>
                  </li>
                )
              })}
            </ol>
          )}
          {pins.length < MAX_PINS && unpinned.length > 0 && (
            <div className="mb-4 flex items-center gap-2">
              <label htmlFor="use-pin-add" className="text-sm">
                Pin
              </label>
              <Select
                id="use-pin-add"
                value=""
                onChange={(e) => e.target.value && setPins((p) => [...p, e.target.value])}
              >
                <option value="">Choose a use</option>
                {unpinned.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                    {u.org?.slug === owner ? '' : ` (${u.org?.name ?? u.madeBy.name})`}
                    {u.public ? '' : ' (private)'}
                  </option>
                ))}
              </Select>
            </div>
          )}
          {message && (
            <Alert variant={message.ok ? 'success' : 'error'} className="mb-3">
              {message.text}
            </Alert>
          )}
          <Button onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : 'Save pins'}
          </Button>
        </>
      )}
    </section>
  )
}
