/**
 * Org settings for the org's page (`/:owner/settings/page`): its cover (a color, and an
 * image over it, tinted or not), pinned collections, the uses pinned under Used by, and a
 * provenance note. The image uploads when it's picked, as the logo does; the rest saves
 * with the button.
 */
import { type FormEvent, useState } from 'react'

import {
  COVER_COLORS,
  Cover,
  coverColorFor,
  type OrgCollection,
  OrgLogo,
} from '~/components/org-page'
import PinList from '~/components/PinList'
import { Alert, Button, Checkbox, Input } from '~/components/ui'
import { linkLabel, PrivatePill, UseImage, type UseView } from '~/components/uses'
import { shrinkImage } from '~/lib/images'

const MAX_PINNED = 4
/** The server's MAX_PINNED_USES. */
const MAX_PINNED_USES = 8

export default function OrgPageSettings({
  owner,
  org,
  initial,
  collections,
  usedBy,
  pins = true,
}: {
  owner: string
  /**
   * Whether to offer pinned collections and uses. Pins are chosen among what the org's
   * members see, private ones too: a KF admin who isn't a member sees only the public
   * ones, so saving would drop the others (server api/accounts.ts refuses it).
   */
  pins?: boolean
  /** The org as its page shows it, for the preview. */
  org: { displayName: string; avatarUrl: string | null }
  initial: {
    coverColor: string | null
    coverImageUrl: string | null
    coverTint: boolean
    pinned: string[]
    provenanceNote: string | null
  }
  collections: OrgCollection[]
  /** Everything the org's Used by lists, as its members see it, and its pins. */
  usedBy: { uses: UseView[]; pinned: string[] }
}) {
  const [coverColor, setCoverColor] = useState<string | null>(initial.coverColor)
  const [custom, setCustom] = useState(
    initial.coverColor && !COVER_COLORS.includes(initial.coverColor) ? initial.coverColor : '',
  )
  const [pinned, setPinned] = useState<string[]>(
    initial.pinned.filter((id) => collections.some((c) => c.id === id)),
  )
  const usesById = new Map(usedBy.uses.map((u) => [u.id, u]))
  const [savedUsePins, setSavedUsePins] = useState(usedBy.pinned.filter((id) => usesById.has(id)))
  const [usePins, setUsePins] = useState(savedUsePins)
  const [note, setNote] = useState(initial.provenanceNote ?? '')
  const [coverImageUrl, setCoverImageUrl] = useState(initial.coverImageUrl)
  const [coverTint, setCoverTint] = useState(initial.coverTint)
  const [uploading, setUploading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  /** The Save button's result, shown beside it. */
  const [saved, setSaved] = useState<{ ok: boolean; text: string } | null>(null)

  const byId = new Map(collections.map((c) => [c.id, c]))
  const unpinned = collections.filter((c) => !pinned.includes(c.id))
  const automatic = coverColorFor({ slug: owner, coverColor: null })

  // A hidden use can't be pinned.
  const unpinnedUses = usedBy.uses.filter((u) => !usePins.includes(u.id) && !u.hidden)

  async function save(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    setSaved(null)
    try {
      const res = await fetch(`/api/accounts/${owner}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          coverColor,
          coverTint,
          provenanceNote: note,
          ...(pins ? { pinned } : {}),
        }),
      })
      let body = await res.json().catch(() => ({}))
      if (!res.ok) return setSaved({ ok: false, text: body.error ?? 'Save failed.' })
      if (pins && usePins.join() !== savedUsePins.join()) {
        const pins = await fetch(`/api/accounts/${owner}/pinned-uses`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ pinned: usePins }),
        })
        body = await pins.json().catch(() => ({}))
        if (!pins.ok)
          return setSaved({ ok: false, text: body.error ?? 'The pinned uses were not saved.' })
        setSavedUsePins(usePins)
      }
      setSaved({ ok: true, text: 'Page settings saved.' })
    } finally {
      setSaving(false)
    }
  }

  /** Uploads as soon as a file is picked, or removes the image: one button each. */
  async function changeImage(file: File | null) {
    setUploading(true)
    setMessage(null)
    try {
      let res: Response
      if (file) {
        const form = new FormData()
        form.append('cover', await shrinkImage(file, 2560))
        res = await fetch(`/api/accounts/${owner}/cover`, {
          method: 'POST',
          credentials: 'include',
          body: form,
        })
      } else {
        res = await fetch(`/api/accounts/${owner}/cover`, {
          method: 'DELETE',
          credentials: 'include',
        })
      }
      const body = await res.json().catch(() => ({}))
      if (res.ok) {
        setCoverImageUrl(file ? body.coverImageUrl : null)
        setMessage({ ok: true, text: file ? 'Cover image updated.' : 'Cover image removed.' })
      } else {
        setMessage({ ok: false, text: body.error ?? 'Upload failed.' })
      }
    } finally {
      setUploading(false)
    }
  }

  const swatch = (color: string | null, label: string) => {
    const on = coverColor === color
    return (
      <label
        key={label}
        title={label}
        className={`relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-[6px] ${
          on ? 'ring-ink ring-2 ring-offset-2' : ''
        }`}
        style={{ backgroundColor: color ?? automatic }}
      >
        <input
          type="radio"
          name="cover"
          className="sr-only"
          checked={on}
          onChange={() => setCoverColor(color)}
        />
        <span className="sr-only">{label}</span>
        {color === null && (
          <span aria-hidden="true" className="text-[10px] font-semibold text-white">
            Auto
          </span>
        )}
      </label>
    )
  }

  return (
    <form onSubmit={save} className="mb-10 space-y-6">
      {message && <Alert variant={message.ok ? 'success' : 'error'}>{message.text}</Alert>}

      <div>
        <p className="mb-1 text-sm font-medium">Cover</p>
        <p className="text-ink-muted mb-3 text-xs">
          The band across the top of the page, behind the logo.
        </p>
        {/* The top of the page as visitors will see it, changing as you edit. */}
        <div className="border-rule rounded-surface overflow-hidden border">
          <Cover account={{ slug: owner, coverColor, coverImageUrl, coverTint }} className="h-28" />
          <div className="-mt-3 flex items-end gap-3 px-4 pb-4">
            <OrgLogo
              account={{ ...org, slug: owner, coverColor }}
              size="md"
              className="ring-parchment relative z-10 ring-4"
            />
            <div className="min-w-0 pb-0.5">
              <p className="truncate text-lg leading-tight font-bold">{org.displayName}</p>
              <p className="text-ink-muted font-mono text-xs">@{owner}</p>
            </div>
          </div>
        </div>
      </div>

      <fieldset>
        <legend className="mb-1 text-sm font-medium">Cover image</legend>
        <p className="text-ink-muted mb-3 text-xs">
          Optional. A wide photo or graphic, at least 1600 pixels across. JPEG, PNG, GIF, or WebP.
          Large images are scaled down; GIFs must be 3 MiB or smaller.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <label
            className={`border-rule bg-parchment hover:bg-parchment-dark rounded-control inline-flex cursor-pointer items-center border px-2.5 py-1 text-xs font-medium transition-colors focus-within:outline-2 ${uploading ? 'pointer-events-none opacity-60' : ''}`}
          >
            <input
              type="file"
              name="cover"
              accept="image/jpeg,image/png,image/gif,image/webp"
              className="sr-only"
              disabled={uploading}
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void changeImage(file)
              }}
            />
            {uploading ? 'Uploading…' : coverImageUrl ? 'Replace image…' : 'Upload image…'}
          </label>
          {coverImageUrl && (
            <Button
              size="sm"
              variant="ghost"
              disabled={uploading}
              onClick={() => void changeImage(null)}
            >
              Remove
            </Button>
          )}
        </div>
        {coverImageUrl && (
          <label className="mt-3 flex items-start gap-2 text-sm">
            <Checkbox
              checked={coverTint}
              onChange={(e) => setCoverTint(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              Tint the image with the cover color
              <span className="text-ink-muted block text-xs">
                Keeps a busy photo quiet behind the logo. Saved with the button below.
              </span>
            </span>
          </label>
        )}
      </fieldset>

      <fieldset>
        <legend className="mb-1 text-sm font-medium">Cover color</legend>
        <p className="text-ink-muted mb-3 text-xs">
          {coverImageUrl
            ? 'Shows while the image loads, and tints it when that is on.'
            : 'Auto picks one from the slug.'}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          {swatch(null, 'Automatic')}
          {COVER_COLORS.map((c) => swatch(c, c))}
          <label className="flex items-center gap-2 text-xs">
            <input
              type="color"
              value={custom || coverColor || automatic}
              onChange={(e) => {
                setCustom(e.target.value)
                setCoverColor(e.target.value)
              }}
              className="h-9 w-9 cursor-pointer"
            />
            Your own
          </label>
        </div>
      </fieldset>

      {pins && (
        <>
          <fieldset>
            <legend className="mb-1 text-sm font-medium">Pinned collections</legend>
            <p className="text-ink-muted mb-3 text-xs">
              Up to {MAX_PINNED}, shown as small cards above the list of all collections. With none
              pinned, the page shows just the list.
            </p>
            <PinList
              id="pin-add"
              pins={pinned}
              onChange={setPinned}
              max={MAX_PINNED}
              nameOf={(id) => byId.get(id)?.name ?? id}
              row={(id) => (
                <span className="min-w-0 flex-1 truncate text-sm">
                  <span className="font-medium">{byId.get(id)?.name}</span>{' '}
                  <span className="text-ink-muted font-mono text-xs">{byId.get(id)?.slug}</span>
                </span>
              )}
              choices={unpinned.map((c) => ({
                id: c.id,
                label: `${c.name}${c.public ? '' : ' (private)'}`,
              }))}
              choose="Choose a collection"
            />
            {collections.length === 0 && (
              <p className="text-ink-muted text-sm">No collections to pin yet.</p>
            )}
          </fieldset>

          <fieldset id="pinned-uses">
            <legend className="mb-1 text-sm font-medium">Pinned under Used by</legend>
            <p className="text-ink-muted mb-3 text-xs">
              Up to {MAX_PINNED_USES}, shown as rows in the page's sidebar: anything built using the
              organization's collections, other people's too. Private ones show only to members.
            </p>
            <PinList
              id="use-pin-add"
              pins={usePins}
              onChange={setUsePins}
              max={MAX_PINNED_USES}
              nameOf={(id) => usesById.get(id)?.name ?? id}
              row={(id) => {
                const u = usesById.get(id)!
                return (
                  <>
                    <div className="border-rule rounded-surface relative h-9 w-9 shrink-0 overflow-hidden border">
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
                  </>
                )
              }}
              choices={unpinnedUses.map((u) => ({
                id: u.id,
                label: `${u.name}${u.org?.slug === owner ? '' : ` (${u.org?.name ?? u.madeBy.name})`}${u.public ? '' : ' (private)'}`,
              }))}
              choose="Choose a use"
            />
            {usedBy.uses.length === 0 && (
              <p className="text-ink-muted text-sm">
                Nothing is listed as built using these collections yet.
              </p>
            )}
          </fieldset>
        </>
      )}

      <div>
        <label htmlFor="provenanceNote" className="mb-1 block text-sm font-medium">
          Provenance note
        </label>
        <Input
          id="provenanceNote"
          value={note}
          maxLength={300}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Imported by … Not maintained or endorsed by …"
        />
        <p className="text-ink-muted mt-1 text-xs">
          For data published on someone else's behalf: who made it, and who does not stand behind
          it. Shown under the organization's name in small type.
        </p>
      </div>

      {saved && <Alert variant={saved.ok ? 'success' : 'error'}>{saved.text}</Alert>}
      <Button type="submit" disabled={saving}>
        {saving ? 'Saving…' : 'Save page settings'}
      </Button>
    </form>
  )
}
