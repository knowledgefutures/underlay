/**
 * Declare new use, and edit one: name, link, description, image, public or private, who
 * it's for, and the collections it uses (planning: used-by.md).
 */
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'

import { CopyButton } from '~/components/copy-button'
import { Alert, Button, ButtonLink, Field, Input, Textarea } from '~/components/ui'
import { PrivatePill, UseImage, type UseView } from '~/components/uses'
import { useAppContext } from '~/lib/app-context'
import { shrinkImage } from '~/lib/images'

export interface PickedCollection {
  /** owner/slug */
  key: string
  name: string | null
  public: boolean
  major: boolean
  minor: boolean
  patch: boolean
}

const BUMPS = ['major', 'minor', 'patch'] as const

/** Look a collection up by "owner/slug", as the caller can read it. */
async function lookUp(key: string): Promise<PickedCollection | null> {
  const [owner, slug] = key.split('/')
  if (!owner || !slug) return null
  const res = await fetch(
    `/api/collections/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`,
    {
      credentials: 'include',
    },
  )
  if (!res.ok) return null
  const c = (await res.json()) as { ownerSlug: string; slug: string; name: string; public: boolean }
  return {
    key: `${c.ownerSlug}/${c.slug}`,
    name: c.name,
    public: c.public,
    major: false,
    minor: false,
    patch: false,
  }
}

export default function UseForm({
  use,
  initialCollections,
  unseen = 0,
  initialFor,
  offered = null,
}: {
  /** The use being edited; absent to declare a new one. */
  use?: UseView
  initialCollections: PickedCollection[]
  /** Collections it lists that its owner can no longer read: not shown, dropped on save. */
  unseen?: number
  /** The org slug the For field starts on. */
  initialFor?: string | null
  /**
   * An org's collections to pick from as a checklist (`?from=<org>`, the org page's
   * Declare new use): ticking one adds it.
   */
  offered?: { org: { slug: string; name: string }; collections: PickedCollection[] } | null
}) {
  const navigate = useNavigate()
  const { currentUser } = useAppContext()
  const manageable = useMemo(
    () =>
      ((currentUser?.orgs ?? []) as { slug: string; displayName: string; role: string }[])
        .filter((o) => o.role === 'owner' || o.role === 'admin')
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [currentUser],
  )

  const [name, setName] = useState(use?.name ?? '')
  const [link, setLink] = useState(use?.link ?? '')
  const [description, setDescription] = useState(use?.description ?? '')
  const [isPublic, setIsPublic] = useState(use?.public ?? true)
  const [forOrg, setForOrg] = useState<string>(
    use
      ? (use.org?.slug ?? '')
      : initialFor && manageable.some((o) => o.slug === initialFor)
        ? initialFor
        : '',
  )
  const [collections, setCollections] = useState<PickedCollection[]>(initialCollections)
  const [adding, setAdding] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [image, setImage] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [webhookUrl, setWebhookUrl] = useState(use?.webhook?.url ?? '')
  const [webhookEnabled, setWebhookEnabled] = useState(use?.webhook?.enabled ?? true)
  /** A new webhook's secret, shown once after saving, with an image that failed to upload. */
  const [secret, setSecret] = useState<{
    id: string
    value: string
    imageError: string | null
  } | null>(null)
  /** Once declared, saving again edits it, never declares a second one. */
  const [savedId, setSavedId] = useState<string | null>(use?.id ?? null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Collections in the person's orgs, offered as they type: fetched when they first do.
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [wantSuggestions, setWantSuggestions] = useState(false)
  useEffect(() => {
    if (!wantSuggestions) return
    const orgs = ((currentUser?.orgs ?? []) as { slug: string }[]).slice(0, 10)
    void Promise.all(
      orgs.map((o) =>
        fetch(`/api/accounts/${o.slug}/collections`, { credentials: 'include' })
          .then((r) => (r.ok ? r.json() : []))
          .then((cs: { slug: string }[]) => cs.map((c) => `${o.slug}/${c.slug}`))
          .catch(() => [] as string[]),
      ),
    ).then((lists) => setSuggestions(lists.flat()))
  }, [currentUser, wantSuggestions])

  useEffect(() => {
    if (!image) return setPreview(null)
    const url = URL.createObjectURL(image)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [image])

  async function add() {
    const key = adding.trim().replace(/^\/+|\/+$/g, '')
    setAddError(null)
    if (!key) return
    if (collections.some((c) => c.key === key)) {
      setAdding('')
      return
    }
    const found = await lookUp(key)
    if (!found) {
      setAddError(`No collection ${key} that you can read. Name it as owner/slug.`)
      return
    }
    setCollections((cs) => [...cs, found])
    setAdding('')
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!collections.length) return setError('Add at least one collection it uses.')
    setSaving(true)
    try {
      const body = {
        name,
        link: link.trim() || null,
        description: description.trim() || null,
        public: isPublic,
        org: forOrg || null,
        collections: collections.map((c) => ({
          collection: c.key,
          major: c.major,
          minor: c.minor,
          patch: c.patch,
        })),
        webhookUrl: webhookUrl.trim() || null,
        webhookEnabled,
      }
      if (use && (use.org?.slug ?? '') === forOrg) delete (body as { org?: unknown }).org
      const res = await fetch(savedId ? `/api/uses/${savedId}` : '/api/uses', {
        method: savedId ? 'PATCH' : 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const saved = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(saved.error ?? 'Could not save')
      setSavedId(saved.id)
      let imageError: string | null = null
      if (image) {
        const form = new FormData()
        form.append('image', await shrinkImage(image, 1280))
        const up = await fetch(`/api/uses/${saved.id}/image`, {
          method: 'POST',
          credentials: 'include',
          body: form,
        })
        if (up.ok) setImage(null)
        else {
          const b = await up.json().catch(() => ({}))
          imageError = `Saved, but the image wasn't: ${b.error ?? 'upload failed'}`
        }
      }
      // The secret comes back this once: show it even when the image failed.
      if (saved.webhookSecret) {
        setSecret({ id: saved.id, value: saved.webhookSecret, imageError })
        setSaving(false)
        return
      }
      if (imageError) throw new Error(imageError)
      void navigate(`/uses/${saved.id}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSaving(false)
    }
  }

  const flagsVisible = !!webhookUrl.trim()
  // Collections picked from the offered checklist show there; the rest in the list below.
  const offeredKeys = new Set(offered?.collections.map((c) => c.key) ?? [])
  const others = collections.filter((c) => !offeredKeys.has(c.key))
  const notifyFlags = (c: PickedCollection) => (
    <span className="text-ink-muted flex items-center gap-2.5 text-xs">
      Notify on
      {BUMPS.map((b) => (
        <label key={b} className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={c[b]}
            onChange={(e) =>
              setCollections((cs) =>
                cs.map((x) => (x.key === c.key ? { ...x, [b]: e.target.checked } : x)),
              )
            }
          />
          {b}
        </label>
      ))}
    </span>
  )
  const forName =
    manageable.find((o) => o.slug === forOrg)?.displayName ??
    (use?.org?.slug === forOrg ? use.org.name : forOrg)
  // A use for nobody is its maker's own: only they make an org's use theirs.
  const offerJustYou = !use || !use.org || !!use.madeByYou
  // An org's use lists public collections and the org's own, never another org's private one.
  const barred = forOrg
    ? collections.filter((c) => !c.public && c.key.split('/')[0] !== forOrg)
    : []
  const handingOn = !!use && (use.org?.slug ?? '') !== forOrg

  if (secret)
    return (
      <div className="flex flex-col gap-4">
        <Alert variant="success">
          {use ? 'Saved. Its webhook has a new secret.' : 'Saved. Its webhook is set up.'}
        </Alert>
        {secret.imageError && <Alert variant="error">{secret.imageError}</Alert>}
        <div>
          <p className="mb-1.5 text-sm font-medium">Webhook secret</p>
          <div className="bg-parchment-dark/60 border-rule rounded-control flex items-center gap-2 border px-2.5 py-1.5">
            <code className="min-w-0 flex-1 font-mono text-xs break-all">{secret.value}</code>
            <CopyButton text={secret.value} label="Copy" />
          </div>
          <p className="text-ink-muted mt-1 text-xs">
            Shown this once. Each delivery is signed with it: check the{' '}
            <code>x-underlay-signature</code> header, <code>sha256=</code> and the HMAC-SHA256 of
            the body. Rotate it on the use's page to get a new one.
          </p>
        </div>
        <div>
          <ButtonLink to={`/uses/${secret.id}`}>Continue</ButtonLink>
        </div>
      </div>
    )

  return (
    <form onSubmit={submit} className="flex flex-col gap-6">
      <Field label="Name" htmlFor="use-name">
        <Input
          id="use-name"
          value={name}
          maxLength={100}
          required
          onChange={(e) => setName(e.target.value)}
          placeholder="Shoreline Atlas"
        />
      </Field>

      <Field
        label="Link"
        htmlFor="use-link"
        hint="Optional: a book, a script, or an internal tool may have none. Its page's social image is used unless you upload one."
      >
        <Input
          id="use-link"
          type="url"
          value={link}
          maxLength={500}
          onChange={(e) => setLink(e.target.value)}
          placeholder="https://"
        />
      </Field>

      <Field label="Description" htmlFor="use-description" hint="Up to 500 characters.">
        <Textarea
          id="use-description"
          value={description}
          maxLength={500}
          rows={3}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>

      <div>
        <p className="text-ink mb-1.5 text-sm font-medium">Image</p>
        <div className="flex items-center gap-4">
          <div className="border-rule rounded-surface relative aspect-[1.91/1] w-40 shrink-0 overflow-hidden border">
            {preview ? (
              <img src={preview} alt="" className="h-full w-full object-cover" />
            ) : (
              <UseImage
                use={{ name: name || '?', imageUrl: use?.imageUrl ?? null }}
                sizes="160px"
                letter="text-3xl"
              />
            )}
          </div>
          <div className="text-ink-muted flex flex-col gap-1 text-xs">
            <label className="text-link cursor-pointer text-sm hover:underline">
              {use?.imageSource === 'upload' || image ? 'Replace image' : 'Upload an image'}
              <input
                type="file"
                accept="image/jpeg,image/png,image/gif,image/webp"
                className="sr-only"
                onChange={(e) => setImage(e.target.files?.[0] ?? null)}
              />
            </label>
            <span>
              {image
                ? image.name
                : use?.imageSource === 'link'
                  ? "From the link's social image."
                  : use?.imageSource === 'upload'
                    ? 'Uploaded.'
                    : 'JPEG, PNG, GIF, or WebP, shown at 1.91:1.'}
            </span>
          </div>
        </div>
      </div>

      <fieldset>
        <legend className="text-ink mb-1.5 text-sm font-medium">Visibility</legend>
        <div className="flex flex-col gap-1.5 text-sm">
          <label className="flex items-baseline gap-2">
            <input type="radio" checked={isPublic} onChange={() => setIsPublic(true)} />
            <span>
              Public{' '}
              <span className="text-ink-muted text-xs">
                Listed under Used by for anyone who can see the collections.
              </span>
            </span>
          </label>
          <label className="flex items-baseline gap-2">
            <input type="radio" checked={!isPublic} onChange={() => setIsPublic(false)} />
            <span>
              Private{' '}
              <span className="text-ink-muted text-xs">
                {forOrg ? `Shown only to ${forName}'s members.` : 'Shown only to you.'}
              </span>
            </span>
          </label>
        </div>
      </fieldset>

      <Field
        label="Listed by"
        htmlFor="use-for"
        hint={
          handingOn
            ? 'Changing this moves it: whoever it is listed by must be able to read every collection it lists, and its webhook gets a new secret.'
            : "An organization's use acts as the organization: its admins edit it, its members see it when it's private, and it lists public collections and the organization's own."
        }
      >
        <select
          id="use-for"
          value={forOrg}
          onChange={(e) => setForOrg(e.target.value)}
          className="border-rule bg-parchment rounded-control w-full border px-3 py-2 text-sm"
        >
          {offerJustYou && <option value="">You</option>}
          {use?.org && !manageable.some((o) => o.slug === use.org!.slug) && (
            <option value={use.org.slug}>{use.org.name}</option>
          )}
          {manageable.map((o) => (
            <option key={o.slug} value={o.slug}>
              {o.displayName}
            </option>
          ))}
        </select>
      </Field>

      <div>
        <p className="text-ink mb-1.5 text-sm font-medium">Collections it uses</p>
        {offered && offered.collections.length > 0 && (
          <fieldset className="mb-3">
            <legend className="text-ink-muted mb-1.5 text-xs">{offered.org.name}</legend>
            <ul className="border-rule rounded-surface border">
              {offered.collections.map((o) => {
                const picked = collections.find((c) => c.key === o.key)
                return (
                  <li
                    key={o.key}
                    className="border-rule flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 last:border-b-0"
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-sm">
                      <input
                        type="checkbox"
                        checked={!!picked}
                        onChange={(e) =>
                          setCollections((cs) =>
                            e.target.checked ? [...cs, o] : cs.filter((x) => x.key !== o.key),
                          )
                        }
                      />
                      <span className="min-w-0 truncate">
                        {o.name ?? o.key.split('/')[1]}{' '}
                        <span className="text-ink-muted font-mono text-xs">{o.key}</span>{' '}
                        {!o.public && <PrivatePill />}
                      </span>
                    </label>
                    {flagsVisible && picked && notifyFlags(picked)}
                  </li>
                )
              })}
            </ul>
          </fieldset>
        )}
        {others.length > 0 && (
          <ul className="border-rule rounded-surface mb-3 border">
            {others.map((c) => (
              <li
                key={c.key}
                className="border-rule flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 last:border-b-0"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  <span className="font-mono text-xs">{c.key}</span>{' '}
                  {c.name && c.name !== c.key.split('/')[1] && (
                    <span className="text-ink-muted">{c.name}</span>
                  )}{' '}
                  {!c.public && <PrivatePill />}
                </span>
                {flagsVisible && notifyFlags(c)}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setCollections((cs) => cs.filter((x) => x.key !== c.key))}
                  aria-label={`Remove ${c.key}`}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        {unseen > 0 && (
          <p className="text-ink-muted mb-3 text-xs">
            And {unseen === 1 ? 'a private collection' : `${unseen} private collections`} it can no
            longer read, removed when you save.
          </p>
        )}
        {barred.length > 0 && (
          <p className="mb-3 text-xs text-red-700" role="alert">
            {barred.map((c) => c.key).join(', ')} {barred.length === 1 ? 'is' : 'are'} private to
            another organization: a use for {forName} can't list{' '}
            {barred.length === 1 ? 'it' : 'them'}. Remove {barred.length === 1 ? 'it' : 'them'}, or
            make the use yours.
          </p>
        )}
        <div className="flex gap-2">
          <label htmlFor="use-add" className="sr-only">
            Add a collection
          </label>
          <Input
            id="use-add"
            list="use-suggestions"
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            onFocus={() => setWantSuggestions(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void add()
              }
            }}
            placeholder="owner/collection"
            className="min-w-0 flex-1 font-mono"
          />
          <datalist id="use-suggestions">
            {suggestions
              .filter((s) => !collections.some((c) => c.key === s))
              .map((s) => (
                <option key={s} value={s} />
              ))}
          </datalist>
          <Button type="button" variant="secondary" onClick={() => void add()}>
            Add
          </Button>
        </div>
        {addError ? (
          <p className="mt-1 text-xs text-red-700" role="alert">
            {addError}
          </p>
        ) : (
          <p className="text-ink-muted mt-1 text-xs">
            {forOrg
              ? `Public collections, or ${forName}'s own. Listing a collection gives no access to it.`
              : 'Public collections, or private ones you can read. Listing a collection gives no access to it.'}
          </p>
        )}
      </div>

      <fieldset>
        <legend className="text-ink mb-1.5 text-sm font-medium">Webhook</legend>
        <Input
          id="use-webhook"
          type="url"
          aria-label="Webhook URL"
          value={webhookUrl}
          maxLength={500}
          onChange={(e) => setWebhookUrl(e.target.value)}
          placeholder="https://"
        />
        <p className="text-ink-muted mt-1 text-xs">
          Optional. One URL for all its collections, sent a signed POST when one publishes a version
          of a kind checked above (major: schemas, minor: records, patch: metadata), including
          versions your own tool pushed. Private collections only while its owner can read them.
        </p>
        {flagsVisible && use?.webhook && (
          <label className="mt-2 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={webhookEnabled}
              onChange={(e) => setWebhookEnabled(e.target.checked)}
            />
            Send deliveries
          </label>
        )}
      </fieldset>

      {error && <Alert variant="error">{error}</Alert>}
      <div>
        <Button type="submit" disabled={saving || !name.trim()}>
          {saving ? 'Saving…' : use ? 'Save' : 'Declare use'}
        </Button>
      </div>
    </form>
  )
}
