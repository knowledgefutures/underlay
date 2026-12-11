/**
 * Uses: what people built using collections (planning: used-by.md). The pieces every page
 * shows them with: a card (the image at 1.91:1, name, link, two lines of description, the
 * collections it uses, who made it), a list row, the org sidebar's row, and the Used by
 * list with its filter chips and Cards or List toggle.
 */
import { useMemo, useState } from 'react'
import { Link } from 'react-router'

import { ButtonLink } from '~/components/ui'
import { useSizedImage } from '~/lib/images'

export interface UseCollection {
  /** null: a collection the viewer can't read. */
  owner: string | null
  slug: string | null
  name: string | null
  public: boolean
  major?: boolean
  minor?: boolean
  patch?: boolean
}

export interface UseView {
  id: string
  name: string
  description: string | null
  link: string | null
  imageUrl: string | null
  imageSource: 'upload' | 'link' | null
  public: boolean
  declaredIn: 'form' | 'cli' | 'meta'
  org: { slug: string; name: string; avatarUrl: string | null; coverColor: string | null } | null
  madeBy: { name: string }
  collections: UseCollection[]
  createdAt: string
  updatedAt: string
  canManage: boolean
  /** The viewer declared it (for those who manage it): only they make an org's use theirs. */
  madeByYou?: boolean
  /** Orgs that hid it from their pages (for its managers). */
  hiddenBy?: { slug: string; name: string }[]
  /** In an org's Used by, for its members: the org hid it. */
  hidden?: boolean
  /** Orgs the viewer administers that it could be hidden from, on its page. */
  hideableFrom?: { slug: string; name: string; hidden: boolean }[]
  /** On its page, for the signed-in viewer: in their Starred list. */
  starred?: boolean
  webhook?: UseWebhook | null
}

export interface UseWebhook {
  url: string
  enabled: boolean
  lastDeliveryAt: string | null
  lastStatus: 'pending' | 'success' | 'failed' | null
}

/** "atlas.coastalsurvey.org", "coastalsurvey.org/report/2025": a link as cards show it. */
export const linkLabel = (link: string) =>
  link
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '')

/**
 * A use's link, out to the thing itself: always a new tab, marked with an arrow (and said so
 * to screen readers). Above a card's own link, so it's its own click. Third parties typed
 * these URLs in, so they lend no search ranking (`nofollow ugc`).
 */
export function UseLinkOut({ link, className = '' }: { link: string; className?: string }) {
  return (
    <a
      data-link-out
      href={link}
      target="_blank"
      rel="noopener noreferrer nofollow ugc"
      className={`text-link relative z-10 inline-flex max-w-full items-center gap-[0.25em] font-mono hover:underline ${className}`}
    >
      <span className="truncate">{linkLabel(link)}</span>
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
        // Centered on the line box it sits a hair high against the mono font's x-height.
        className="h-[0.9em] w-[0.9em] shrink-0 translate-y-px"
      >
        <path d="M7 17 17 7M8 7h9v9" />
      </svg>
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  )
}

function hashIndex(s: string, n: number) {
  let h = 0
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return h % n
}

/** Tile colors for a use without an image, picked by its name. */
const TILE_COLORS = ['#2f6b7a', '#7a5c2f', '#2d5a27', '#5a3e6e', '#8a4b3a']

const fallbackColor = (name: string) => TILE_COLORS[hashIndex(name, TILE_COLORS.length)]!

function SizedImg({ url, sizes, className }: { url: string; sizes: string; className: string }) {
  const img = useSizedImage(url, [64, 128, 256, 640, 1280], sizes)
  return <img {...img} alt="" loading="lazy" className={className} />
}

/**
 * A use's picture: its image, or a tile in a color from its name with the name's first
 * letter. Fills its box; the caller sizes it.
 */
export function UseImage({
  use,
  sizes,
  letter = 'text-base',
}: {
  use: Pick<UseView, 'name' | 'imageUrl'>
  sizes: string
  /** The letter's type size on the fallback tile. */
  letter?: string
}) {
  if (use.imageUrl)
    return <SizedImg url={use.imageUrl} sizes={sizes} className="h-full w-full object-cover" />
  return (
    <div
      aria-hidden="true"
      className={`flex h-full w-full items-center justify-center font-bold text-white ${letter}`}
      style={{ backgroundColor: fallbackColor(use.name) }}
    >
      {[...use.name.trim()][0]?.toUpperCase() ?? '?'}
    </div>
  )
}

/** Marks a use the org hid from its page; only its members see it. */
export function HiddenPill() {
  return (
    <span
      title="Hidden from this organization's page"
      className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-2 text-[11px] leading-[18px] text-amber-800"
    >
      Hidden
    </span>
  )
}

export function PrivatePill() {
  return (
    <span className="border-rule text-ink-muted shrink-0 rounded-full border px-2 text-[11px] leading-[18px]">
      Private
    </span>
  )
}

/** Who made it: the org it's for, or the person's name (there are no public profiles). */
export function MadeBy({ use, link = true }: { use: UseView; link?: boolean }) {
  if (use.org)
    return link ? (
      <Link to={`/${use.org.slug}`} className="text-link relative z-10 hover:underline">
        {use.org.name}
      </Link>
    ) : (
      <>{use.org.name}</>
    )
  return <>{use.madeBy.name}</>
}

/** "Uses sightings, stations": each a link, a private one the viewer can't read as such. */
export function UsesLine({ use, prefix = 'Uses ' }: { use: UseView; prefix?: string }) {
  const hidden = use.collections.filter((c) => !c.slug).length
  const shown = use.collections.filter((c) => c.slug)
  return (
    <span>
      {prefix}
      {shown.map((c, i) => (
        <span key={`${c.owner}/${c.slug}`}>
          {i > 0 && ', '}
          <Link
            to={`/${c.owner}/${c.slug}`}
            className="text-link relative z-10 font-mono text-[11.5px] hover:underline"
          >
            {c.owner}/{c.slug}
          </Link>
        </span>
      ))}
      {hidden > 0 &&
        `${shown.length ? ', and ' : ''}${hidden === 1 ? 'a private collection' : `${hidden} private collections`}`}
    </span>
  )
}

/** A use as a card: the whole card links to its page. */
export function UseCard({ use }: { use: UseView }) {
  return (
    <article
      data-use-card
      className="group border-rule rounded-surface hover:border-ink-muted/60 relative flex min-w-0 flex-col overflow-hidden border bg-white/35 transition-colors hover:bg-white/60"
    >
      <div className="border-rule relative aspect-[1.91/1] overflow-hidden border-b">
        <UseImage
          use={use}
          sizes="(min-width: 1024px) 330px, (min-width: 640px) 50vw, 100vw"
          letter="text-5xl"
        />
      </div>
      <div className="flex flex-1 flex-col px-4 py-3.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="min-w-0 text-[15px] leading-snug font-semibold">
            <Link
              to={`/uses/${use.id}`}
              data-use-title
              className="text-ink underline-offset-3 group-hover:underline after:absolute after:inset-0 after:content-['']"
            >
              {use.name}
            </Link>
          </h3>
          {!use.public && <PrivatePill />}
          {use.hidden && <HiddenPill />}
        </div>
        {use.link && (
          <p className="mt-0.5 min-w-0 text-[11.5px]">
            <UseLinkOut link={use.link} />
          </p>
        )}
        {use.description && (
          <p className="text-ink-light mt-2 line-clamp-2 text-[13.5px]">{use.description}</p>
        )}
        <div className="min-h-2.5 flex-1" />
        <p className="border-rule/55 text-ink-muted flex flex-wrap justify-between gap-x-2.5 gap-y-0.5 border-t pt-2.5 text-xs">
          <UsesLine use={use} />
          <span>
            <MadeBy use={use} />
          </span>
        </p>
      </div>
    </article>
  )
}

/** A use as a list row: thumbnail, name and link, the collections, who made it. */
export function UseRow({ use }: { use: UseView }) {
  return (
    <div
      data-use-card
      className="group border-rule relative grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3.5 border-b px-1 py-2.5 sm:grid-cols-[40px_minmax(0,1.4fr)_minmax(0,1fr)_auto]"
    >
      <div className="border-rule rounded-surface relative h-10 w-10 overflow-hidden border">
        <UseImage use={use} sizes="40px" />
      </div>
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <Link
            to={`/uses/${use.id}`}
            data-use-title
            className="text-ink truncate text-sm font-semibold group-hover:underline after:absolute after:inset-0 after:content-['']"
          >
            {use.name}
          </Link>
          {!use.public && <PrivatePill />}
          {use.hidden && <HiddenPill />}
        </div>
        {use.link && (
          <p className="min-w-0 text-[11.5px]">
            <UseLinkOut link={use.link} />
          </p>
        )}
      </div>
      <div className="text-ink-light hidden min-w-0 text-xs sm:block">
        <UsesLine use={use} prefix="" />
      </div>
      <div className="text-ink-muted text-xs whitespace-nowrap">
        <MadeBy use={use} />
      </div>
    </div>
  )
}

/** A use in the org page's sidebar: thumbnail, name, who made it. */
export function UseSideRow({ use, org }: { use: UseView; org?: string }) {
  // On an org's page its own uses needn't say whose they are.
  const byOther = use.org?.slug !== org
  return (
    <li
      data-use-card
      className="group relative grid grid-cols-[36px_minmax(0,1fr)] items-center gap-2.5 py-1.5"
    >
      <div className="border-rule rounded-surface relative h-9 w-9 overflow-hidden border">
        <UseImage use={use} sizes="36px" letter="text-sm" />
      </div>
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <Link
            to={`/uses/${use.id}`}
            data-use-title
            className="text-ink truncate text-[13.5px] font-semibold group-hover:underline after:absolute after:inset-0 after:content-['']"
          >
            {use.name}
          </Link>
          {!use.public && <PrivatePill />}
          {use.hidden && <HiddenPill />}
        </div>
        <span className="text-ink-muted flex min-w-0 items-center gap-1.5 text-xs">
          {use.link && <UseLinkOut link={use.link} className="min-w-0 text-[11.5px]" />}
          {use.link && byOther && <span aria-hidden="true">·</span>}
          {(byOther || !use.link) && (
            <span className="truncate">
              <MadeBy use={use} link={false} />
            </span>
          )}
        </span>
      </div>
    </li>
  )
}

type Filter = 'all' | 'own' | 'others' | 'private' | 'hidden'
type View = 'cards' | 'list'

/**
 * Used by: a heading, filter chips (All, the org's own, Others, and Private for members),
 * a Cards or List toggle, an action, and the uses. `org` is the org whose own uses the
 * second chip picks out: the collection's owner, or the org whose page this is.
 */
export function UsedByList({
  uses,
  heading,
  org,
  orgName,
  members,
  action,
  empty,
}: {
  uses: UseView[]
  heading: string
  org: string
  /** The org's name, for its chip. */
  orgName: string
  /** Show the Private chip. */
  members: boolean
  action?: { to: string; label: string } | null
  empty: React.ReactNode
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const [view, setView] = useState<View>('cards')
  const groups = useMemo(() => {
    const own = uses.filter((u) => u.org?.slug === org)
    return {
      all: uses,
      own,
      others: uses.filter((u) => u.org?.slug !== org),
      private: uses.filter((u) => !u.public),
      hidden: uses.filter((u) => u.hidden),
    }
  }, [uses, org])
  const chips: [Filter, string, number][] = [
    ['all', 'All', groups.all.length],
    ['own', orgName, groups.own.length],
    ['others', 'Others', groups.others.length],
  ]
  if (members && groups.private.length) chips.push(['private', 'Private', groups.private.length])
  if (groups.hidden.length) chips.push(['hidden', 'Hidden', groups.hidden.length])
  const shown = groups[filter]

  const chip = (on: boolean) =>
    `inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors cursor-pointer ${
      on
        ? 'border-ink bg-ink text-parchment'
        : 'border-rule text-ink-muted hover:text-ink hover:bg-parchment-dark'
    }`
  const toggle = (on: boolean) =>
    `cursor-pointer border-rule px-2.5 py-0.5 text-xs transition-colors first:border-r ${
      on ? 'bg-parchment-dark text-ink font-semibold' : 'text-ink-light hover:text-ink'
    }`

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold">{heading}</h2>
          {uses.length > 0 && (
            <div role="group" aria-label="Filter" className="flex flex-wrap gap-1.5">
              {chips.map(([id, label, n]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={filter === id}
                  onClick={() => setFilter(id)}
                  className={chip(filter === id)}
                >
                  {label} <span className="opacity-60">{n}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {uses.length > 0 && (
            <div
              role="group"
              aria-label="View"
              className="border-rule rounded-control flex overflow-hidden border"
            >
              <button
                type="button"
                aria-pressed={view === 'cards'}
                onClick={() => setView('cards')}
                className={toggle(view === 'cards')}
              >
                Cards
              </button>
              <button
                type="button"
                aria-pressed={view === 'list'}
                onClick={() => setView('list')}
                className={toggle(view === 'list')}
              >
                List
              </button>
            </div>
          )}
          {action && (
            <ButtonLink to={action.to} size="sm">
              {action.label}
            </ButtonLink>
          )}
        </div>
      </div>
      {uses.length === 0 ? (
        empty
      ) : shown.length === 0 ? (
        <p className="text-ink-muted py-4 text-sm">None here.</p>
      ) : view === 'cards' ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((u) => (
            <UseCard key={u.id} use={u} />
          ))}
        </div>
      ) : (
        <div className="border-rule border-t">
          {shown.map((u) => (
            <UseRow key={u.id} use={u} />
          ))}
        </div>
      )}
    </section>
  )
}
