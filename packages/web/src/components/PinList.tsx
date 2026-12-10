/**
 * An ordered list of pins, as org settings › Page edits them (pinned collections, and uses
 * pinned under Used by): drag a row, or Up and Down, to reorder; Unpin; and a select to pin
 * one more, up to `max`.
 */
import { type ReactNode, useState } from 'react'

import { Button, Select } from '~/components/ui'

export default function PinList({
  id,
  pins,
  onChange,
  max,
  row,
  nameOf,
  choices,
  choose,
}: {
  /** The add select's id. */
  id: string
  pins: string[]
  onChange: (pins: string[]) => void
  max: number
  /** A pinned row's content. */
  row: (id: string) => ReactNode
  /** For the buttons' labels. */
  nameOf: (id: string) => string
  /** What can be pinned next, with the select's label for each. */
  choices: { id: string; label: string }[]
  /** The select's first option, "Choose a …". */
  choose: string
}) {
  const [dragging, setDragging] = useState<number | null>(null)

  const move = (from: number, to: number) => {
    if (to < 0 || to >= pins.length || from === to) return
    const next = [...pins]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved!)
    onChange(next)
  }

  return (
    <>
      {pins.length > 0 && (
        <ol className="border-rule rounded-surface mb-3 border">
          {pins.map((pin, i) => (
            <li
              key={pin}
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
              className={`border-rule flex items-center gap-3 border-b px-3 py-2 last:border-b-0 ${
                dragging === i ? 'bg-parchment-dark' : ''
              }`}
            >
              <span
                aria-hidden="true"
                className="text-ink-muted cursor-grab text-sm tracking-[-2px]"
              >
                ⋮⋮
              </span>
              <div className="flex min-w-0 flex-1 items-center gap-3">{row(pin)}</div>
              <span className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={i === 0}
                  onClick={() => move(i, i - 1)}
                  aria-label={`Move ${nameOf(pin)} up`}
                >
                  Up
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={i === pins.length - 1}
                  onClick={() => move(i, i + 1)}
                  aria-label={`Move ${nameOf(pin)} down`}
                >
                  Down
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onChange(pins.filter((x) => x !== pin))}
                  aria-label={`Unpin ${nameOf(pin)}`}
                >
                  Unpin
                </Button>
              </span>
            </li>
          ))}
        </ol>
      )}
      {pins.length < max && choices.length > 0 && (
        <div className="flex items-center gap-2">
          <label htmlFor={id} className="text-sm">
            Pin
          </label>
          <Select
            id={id}
            value=""
            onChange={(e) => e.target.value && onChange([...pins, e.target.value])}
          >
            <option value="">{choose}</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </Select>
        </div>
      )}
    </>
  )
}
