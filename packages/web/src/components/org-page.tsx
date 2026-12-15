/**
 * The pieces of an organization's page (`/:owner`): its header, the collections it pinned,
 * the list of all its collections, and the sidebar. Every org's page has that same shape;
 * only search and sort wait until there are enough collections to need them.
 */
import { useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'

import { ButtonLink, EmptyState, inputClasses, Select } from '~/components/ui'
import { UseSideRow, type UseView } from '~/components/uses'
import { useAppContext } from '~/lib/app-context'
import { formatBytesFixed, formatCount, formatDate, tagLabel } from '~/lib/format'
import { useSizedImage } from '~/lib/images'
import { renderMarkdown } from '~/lib/markdown'
import { signedInHref } from '~/lib/sign-in'
import {
  completeTag,
  parseSearch,
  tagKey,
  tagMatches,
  toggleTag,
  typingTag,
} from '~/lib/tag-search'

export interface OrgAccount {
  id: string
  slug: string
  displayName: string
  avatarUrl: string | null
  bio: string | null
  website: string | null
  tagline: string | null
  location: string | null
  coverColor: string | null
  coverImageUrl: string | null
  coverTint: boolean
  provenanceNote: string | null
  pinned: string[]
  createdAt: string
}

export interface OrgCollection {
  id: string
  slug: string
  name: string
  public: boolean
  createdAt: string
  updatedAt: string
  description: string | null
  tags: string[]
  license: string | null
  latestVersion: string | null
  recordCount: number | null
  totalBytes: number | null
  typeCounts: Record<string, number> | null
  lastPushAt: string | null
  pinned: number | null
}

export interface OrgActivity {
  collectionSlug: string
  collectionName: string
  semver: string
  message: string | null
  recordCount: number
  createdAt: string
}

export interface OrgMember {
  displayName: string
  role?: string
  public?: boolean
  you?: boolean
}

/** Cover colors an org may pick; one is chosen from its slug until it does. */
export const COVER_COLORS = [
  '#22394f',
  '#3b5a40',
  '#1a4a6e',
  '#5b4f8a',
  '#8a3b12',
  '#6e5a3c',
  '#2d5a27',
  '#3d3d38',
]

function hashIndex(s: string, n: number) {
  let h = 0
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return h % n
}

export const coverColorFor = (a: Pick<OrgAccount, 'slug' | 'coverColor'>) =>
  a.coverColor ?? COVER_COLORS[hashIndex(a.slug, COVER_COLORS.length)]!

const n = (v: number) => v.toLocaleString('en-US')

/** "NYC" for nyc, "NYC" for New York City, "WC" for Wren Creek Field Station. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) {
    const w = words[0]!
    return (w.length <= 4 ? w : w[0]!).toUpperCase()
  }
  return words
    .slice(0, words.length <= 3 ? 3 : 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
}

/** The logo tile's width at each size (its box below), for picking an image width. */
const LOGO_SIZES = {
  xs: '20px',
  sm: '40px',
  md: '64px',
  lg: '(min-width: 640px) 112px, 96px',
}

function LogoImage({
  url,
  alt,
  sizes,
  className,
}: {
  url: string
  alt: string
  sizes: string
  className: string
}) {
  const img = useSizedImage(url, [64, 128, 256], sizes)
  return <img {...img} alt={alt} className={className} />
}

/**
 * A cover runs the page's width at 112 to 160px tall. On a phone it's cropped from a
 * wider image (object-cover), so a narrow screen still asks for 640px.
 */
function CoverImage({ url, className }: { url: string; className: string }) {
  const img = useSizedImage(url, [640, 1280, 1920, 2560], '(max-width: 640px) 640px, 100vw')
  return <img {...img} alt="" className={className} />
}

/**
 * An org's logo, the same tile everywhere it shows: a white rounded square with a thin
 * rule, holding the uploaded image or, without one, the org's initials in its cover
 * color. `size` sets the box and the initials' type; the corners scale with it.
 */
export function OrgLogo({
  account,
  size,
  className = '',
}: {
  account: Pick<OrgAccount, 'avatarUrl' | 'displayName' | 'slug' | 'coverColor'>
  size: 'xs' | 'sm' | 'md' | 'lg'
  className?: string
}) {
  const box = {
    xs: 'h-5 w-5 rounded-[4px] text-[8px]',
    sm: 'h-10 w-10 rounded-[8px] text-xs',
    md: 'h-16 w-16 rounded-[12px] text-lg',
    lg: 'h-24 w-24 rounded-[16px] text-2xl sm:h-28 sm:w-28 sm:text-3xl',
  }[size]
  const tile = `border-rule shrink-0 overflow-hidden border bg-white ${box} ${className}`
  if (account.avatarUrl)
    return (
      <LogoImage
        url={account.avatarUrl}
        alt={account.displayName}
        sizes={LOGO_SIZES[size]}
        className={`${tile} object-cover`}
      />
    )
  return (
    <div
      aria-hidden="true"
      className={`${tile} flex items-center justify-center font-bold tracking-wide`}
      style={{ color: coverColorFor(account) }}
    >
      {initials(account.displayName)}
    </div>
  )
}

// ---------------------------------------------------------------- Header

/**
 * The band across the top of the page: the cover color, with the org's image over it.
 * Tinted, the image takes the color's hue and keeps its own light and dark (a duotone),
 * so any photo sits with the page and the logo stays readable over it.
 */
export function Cover({
  account,
  className = '',
}: {
  account: Pick<OrgAccount, 'slug' | 'coverColor' | 'coverImageUrl' | 'coverTint'>
  className?: string
}) {
  return (
    <div
      aria-hidden="true"
      className={`relative overflow-hidden ${className}`}
      style={{ backgroundColor: coverColorFor(account) }}
    >
      {account.coverImageUrl && (
        <CoverImage
          url={account.coverImageUrl}
          className={`absolute inset-0 h-full w-full object-cover ${
            account.coverTint ? 'opacity-80 mix-blend-luminosity' : ''
          }`}
        />
      )}
    </div>
  )
}

export type OrgTab = 'overview' | 'collections' | 'used-by' | 'members' | 'activity'

export function OrgHeader({
  account,
  tabs,
  tab,
  canManage,
  summary,
}: {
  account: OrgAccount
  tabs: { id: OrgTab; label: string; count?: number }[]
  tab: OrgTab
  canManage: boolean
  /** What the org holds (orgSummary): records and size. */
  summary: string[]
}) {
  return (
    <section className="border-rule border-b">
      <Cover account={account} className="h-28 sm:h-40" />
      <div className="mx-auto max-w-5xl px-4">
        {/* The logo straddles the cover's edge; the name sits on the logo's baseline, so the
            two read as one block, and everything below shares the logo's left edge. */}
        <div className="-mt-6 flex items-end gap-4 sm:-mt-8 sm:gap-5">
          <OrgLogo account={account} size="lg" className="ring-parchment relative z-10 ring-4" />
          <div className="min-w-0 flex-1 pb-1">
            <h1 className="truncate text-2xl leading-tight font-bold tracking-tight sm:text-3xl">
              {account.displayName}
            </h1>
            <p className="text-ink-muted font-mono text-sm leading-6">@{account.slug}</p>
          </div>
          {canManage && (
            <ButtonLink to={`/${account.slug}/settings`} variant="secondary" className="mb-2">
              Settings
            </ButtonLink>
          )}
        </div>

        {account.tagline && (
          <p className="mt-5 max-w-2xl text-lg leading-snug">{account.tagline}</p>
        )}

        {/* One line of plain facts, one separator, no icons. */}
        <p
          className={`text-ink-light flex flex-wrap items-center gap-x-2 gap-y-1 text-sm ${account.tagline ? 'mt-2' : 'mt-5'}`}
        >
          {[
            account.location,
            account.website ? (
              <a
                key="website"
                href={account.website}
                target="_blank"
                rel="noopener noreferrer"
                className="text-link hover:underline"
              >
                {account.website.replace(/^https?:\/\//, '').replace(/\/$/, '')}
              </a>
            ) : null,
            `Joined ${formatDate(account.createdAt, 'month')}`,
            ...summary,
          ]
            .filter(Boolean)
            .map((item, i, all) => (
              // The dot follows its item, so a wrapped line starts with a fact, not a dot.
              <span key={i} className="inline-flex items-center gap-x-2">
                {item}
                {i < all.length - 1 && (
                  <span aria-hidden="true" className="text-ink-muted">
                    ·
                  </span>
                )}
              </span>
            ))}
        </p>

        {account.provenanceNote && (
          <p className="text-ink-muted mt-1.5 text-xs">{account.provenanceNote}</p>
        )}

        <nav aria-label="Organization" className="-mx-3 mt-6 -mb-px flex gap-1 overflow-x-auto">
          {tabs.map((t) => (
            <Link
              key={t.id}
              to={t.id === 'overview' ? `/${account.slug}` : `/${account.slug}?tab=${t.id}`}
              preventScrollReset
              aria-current={t.id === tab ? 'page' : undefined}
              className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm whitespace-nowrap no-underline ${
                t.id === tab
                  ? 'border-ink text-ink font-semibold'
                  : 'text-ink-light hover:text-ink border-transparent'
              }`}
            >
              {t.label}
              {t.count !== undefined && (
                <span className="bg-parchment-dark text-ink rounded-full px-2 text-xs font-normal">
                  {n(t.count)}
                </span>
              )}
            </Link>
          ))}
        </nav>
      </div>
    </section>
  )
}

function Icon({ name }: { name: 'copy' | 'check' }) {
  const paths = {
    copy: (
      <>
        <rect x="9" y="9" width="13" height="13" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </>
    ),
    check: <path d="M20 6 9 17l-5-5" />,
  }
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
    >
      {paths[name]}
    </svg>
  )
}

// ---------------------------------------------------------------- Summary

/** "2,038,025 records", "1.1 GiB": what the org holds. The collection count is on its tab. */
export function orgSummary(collections: OrgCollection[]): string[] {
  const records = collections.reduce((s, c) => s + (c.recordCount ?? 0), 0)
  const bytes = collections.reduce((s, c) => s + (c.totalBytes ?? 0), 0)
  if (!records) return []
  return [`${n(records)} ${records === 1 ? 'record' : 'records'}`, formatBytesFixed(bytes)]
}

// ---------------------------------------------------------------- Collections

/**
 * A collection as a card. Two lines read across it: the owner/slug, small, over the name,
 * and opposite them, right-aligned, its size and date, small, over its record count. The
 * description and tags run below both. On a narrow card (a phone, a pinned card) size,
 * date and count move to a footer line instead. The whole card is the link (the title's link
 * stretches over it); the tags sit above that and filter the list, when `onTag` is given.
 */
function CollectionCard({
  owner,
  c,
  tags: selected = [],
  onTag,
}: {
  owner: string
  c: OrgCollection
  /** The tag keys the list is filtered to (lib/tag-search.ts tagKey). */
  tags?: string[]
  onTag?: (tag: string) => void
}) {
  const details = [
    c.totalBytes ? formatBytesFixed(c.totalBytes) : null,
    c.lastPushAt ? formatDate(c.lastPushAt) : null,
  ].filter(Boolean)
  return (
    <article className="group border-rule rounded-surface hover:border-ink-muted/60 @container relative min-w-0 border bg-white/30 px-4 py-4 transition-colors hover:bg-white/55 sm:px-[18px]">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 gap-y-1">
        <p className="text-ink-muted truncate font-mono text-[11.5px]">
          {owner}/{c.slug}
        </p>
        {/* On a narrow card (a phone, a pinned card) what it holds moves to a footer, so
            the slug and the name have the card's width. */}
        <p
          className="text-ink-muted hidden text-right text-xs whitespace-nowrap tabular-nums @[26rem]:block"
          title={c.lastPushAt ? `Last updated ${formatDate(c.lastPushAt)}` : undefined}
        >
          {details.join(' · ')}
        </p>
        <div className="col-span-2 col-start-1 flex min-w-0 items-baseline gap-2.5 @[26rem]:col-span-1">
          <h3 className="min-w-0 text-base leading-snug font-semibold">
            <Link
              to={`/${owner}/${c.slug}`}
              className="text-ink underline-offset-3 group-hover:underline after:absolute after:inset-0 after:content-['']"
            >
              {c.name}
            </Link>
          </h3>
          {!c.public && (
            <span className="border-rule text-ink-muted shrink-0 rounded-full border px-2 text-[11px]">
              Private
            </span>
          )}
        </div>
        <p className="hidden text-right text-sm font-medium whitespace-nowrap tabular-nums @[26rem]:block">
          {c.recordCount === null ? (
            <span className="text-ink-muted text-xs font-normal">No versions yet</span>
          ) : (
            `${formatCount(c.recordCount)} ${c.recordCount === 1 ? 'record' : 'records'}`
          )}
        </p>
      </div>
      {c.description && (
        <p className="text-ink-light mt-2 line-clamp-2 max-w-[72ch] text-[13.5px]">
          {c.description}
        </p>
      )}
      {onTag && c.tags.length > 0 && (
        <div className="relative z-10 mt-2.5 flex flex-wrap gap-1.5">
          {c.tags.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={selected.includes(tagKey(t))}
              title={
                selected.includes(tagKey(t))
                  ? `Stop filtering by ${tagLabel(t)}`
                  : `Show collections tagged ${tagLabel(t)}`
              }
              onClick={() => onTag(t)}
              className={`cursor-pointer rounded-full border px-2.5 text-[11.5px] leading-5 transition-colors ${
                selected.includes(tagKey(t))
                  ? 'border-ink bg-ink text-parchment'
                  : 'border-rule text-ink-muted hover:border-ink-muted hover:text-ink'
              }`}
            >
              {tagLabel(t)}
            </button>
          ))}
        </div>
      )}
      <p className="border-rule/55 text-ink-muted mt-3 border-t pt-2.5 text-xs tabular-nums @[26rem]:hidden">
        {c.recordCount === null ? (
          'No versions yet'
        ) : (
          <>
            <span className="text-ink font-medium">{formatCount(c.recordCount)}</span>{' '}
            {c.recordCount === 1 ? 'record' : 'records'}
            {details.map((d) => ` · ${d}`).join('')}
          </>
        )}
      </p>
    </article>
  )
}

type Sort = 'records' | 'recent' | 'name'

/** Tag suggestions shown while typing `tag:`. */
const SUGGESTIONS = 8

/** The search in the page's URL (`?q=`), kept without a navigation so the page doesn't reload. */
function useUrlSearch(): [string, (q: string) => void] {
  const [params] = useSearchParams()
  const [q, setQ] = useState(params.get('q') ?? '')
  const set = (next: string) => {
    setQ(next)
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (next.trim()) url.searchParams.set('q', next.trim())
    else url.searchParams.delete('q')
    window.history.replaceState(window.history.state, '', url)
  }
  return [q, set]
}

/**
 * Every collection, as cards; with search and sort when `controls`. The search takes plain
 * words and tag terms (`tag:conservation`; lib/tag-search.ts), and a tag on a card adds or
 * removes its term, so there's no row of tag buttons.
 */
export function CollectionsBrowser({
  owner,
  collections,
  newCollection,
  controls,
}: {
  owner: string
  collections: OrgCollection[]
  newCollection: boolean
  /** Search and sort: for an org with enough collections to need them. */
  controls: boolean
}) {
  const [q, setQ] = useUrlSearch()
  const [sort, setSort] = useState<Sort>('records')
  const [focused, setFocused] = useState(false)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // Every tag with how many collections have it, most used first.
  const allTags = useMemo(() => {
    const counts = new Map<string, number>()
    for (const c of collections) for (const t of c.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [collections])

  const parsed = useMemo(() => {
    const all = parseSearch(q)
    // A tag term still being typed (`tag:con`) that only begins a tag doesn't filter yet,
    // so the list doesn't empty behind the suggestions; a whole tag, or no tag, does.
    const typing = typingTag(q)
    if (!typing) return all
    const key = tagKey(typing.prefix)
    const keys = allTags.map(([t]) => tagKey(t))
    if (!key || (!keys.includes(key) && keys.some((k) => k.startsWith(key))))
      return { ...all, tags: parseSearch(q.slice(0, typing.start)).tags }
    return all
  }, [q, allTags])
  const shown = useMemo(() => {
    const needle = parsed.text.toLowerCase()
    return collections
      .filter((c) => parsed.tags.every((key) => c.tags.some((t) => tagMatches(t, key))))
      .filter(
        (c) =>
          !needle ||
          [c.name, c.slug, c.description ?? '', ...c.tags, ...Object.keys(c.typeCounts ?? {})]
            .join(' ')
            .toLowerCase()
            .includes(needle),
      )
      .sort((a, b) =>
        sort === 'name'
          ? a.name.localeCompare(b.name)
          : sort === 'recent'
            ? (b.lastPushAt ?? '').localeCompare(a.lastPushAt ?? '')
            : (b.recordCount ?? -1) - (a.recordCount ?? -1),
      )
  }, [collections, parsed, sort])

  // While a tag term is being typed: the tags it could be, not already in the search.
  const typing = typingTag(q)
  const suggestions = useMemo(() => {
    if (!typing) return []
    const prefix = tagKey(typing.prefix)
    // Tags already in the search before the one being typed.
    const done = parseSearch(q.slice(0, typing.start)).tags
    return allTags
      .filter(
        ([t]) =>
          !done.includes(tagKey(t)) &&
          (tagKey(t).startsWith(prefix) || tagKey(tagLabel(t)).startsWith(prefix)),
      )
      .slice(0, SUGGESTIONS)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTags, q])
  const open = focused && suggestions.length > 0

  const pick = (tag: string) => {
    setQ(completeTag(q, tag))
    setActive(0)
    inputRef.current?.focus()
  }
  const onTag = (tag: string) => setQ(toggleTag(q, tag))
  const filtered = shown.length !== collections.length
  const tagNames = parsed.tags.map((key) => {
    const found = allTags.find(([t]) => tagMatches(t, key))
    return tagLabel(found ? found[0] : key)
  })
  // The placeholder shows the syntax with a tag this org uses that narrows the list.
  const example = (allTags.find(([, n]) => n < collections.length) ?? allTags[0])?.[0]

  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-ink-muted text-xs font-semibold tracking-wide uppercase">
          All collections
        </h2>
        {newCollection && (
          <ButtonLink to={`/new?owner=${owner}`} size="sm" variant="secondary">
            New collection
          </ButtonLink>
        )}
      </div>
      {controls && (
        <div className="flex gap-2">
          <div className="relative min-w-0 flex-1">
            <label htmlFor="org-search" className="sr-only">
              Search collections
            </label>
            <input
              ref={inputRef}
              id="org-search"
              type="search"
              value={q}
              autoComplete="off"
              role="combobox"
              aria-expanded={open}
              aria-controls="org-search-tags"
              aria-autocomplete="list"
              aria-activedescendant={open ? `org-search-tag-${active}` : undefined}
              onChange={(e) => {
                setQ(e.target.value)
                setActive(0)
              }}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onKeyDown={(e) => {
                if (!open) return
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setActive((i) => (i + 1) % suggestions.length)
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setActive((i) => (i - 1 + suggestions.length) % suggestions.length)
                } else if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  pick(suggestions[active]![0])
                } else if (e.key === 'Escape') {
                  setFocused(false)
                }
              }}
              placeholder={example ? `Search, or tag:${example}` : 'Search collections'}
              className={`${inputClasses} w-full`}
            />
            {open && (
              <ul
                id="org-search-tags"
                role="listbox"
                aria-label="Tags"
                className="bg-parchment border-rule rounded-control absolute top-full right-0 left-0 z-20 mt-1 overflow-hidden border shadow-sm"
              >
                {suggestions.map(([t, count], i) => (
                  <li
                    key={t}
                    id={`org-search-tag-${i}`}
                    role="option"
                    aria-selected={i === active}
                    // Before the input's blur, so the click lands.
                    onMouseDown={(e) => {
                      e.preventDefault()
                      pick(t)
                    }}
                    onMouseEnter={() => setActive(i)}
                    className={`flex cursor-pointer items-baseline justify-between gap-3 px-3 py-1.5 text-sm ${
                      i === active ? 'bg-parchment-dark' : ''
                    }`}
                  >
                    <span>
                      {tagLabel(t)}{' '}
                      <span className="text-ink-muted font-mono text-xs">tag:{t}</span>
                    </span>
                    <span className="text-ink-muted text-xs tabular-nums">{count}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="w-40 shrink-0">
            <label htmlFor="org-sort" className="sr-only">
              Sort
            </label>
            <Select id="org-sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              <option value="records">Most records</option>
              <option value="recent">Recently published</option>
              <option value="name">Name</option>
            </Select>
          </div>
        </div>
      )}
      {filtered && (
        <p className={`text-ink-muted text-xs ${controls ? 'mt-3' : ''}`}>
          Showing {shown.length} of {collections.length}
          {tagNames.length ? ` tagged ${tagNames.join(' and ')}` : ''}.{' '}
          <button
            type="button"
            onClick={() => setQ('')}
            className="text-link cursor-pointer hover:underline"
          >
            Show all
          </button>
        </p>
      )}
      <div className={`flex flex-col gap-3 ${controls || filtered ? 'mt-4' : ''}`}>
        {shown.map((c) => (
          <CollectionCard key={c.id} owner={owner} c={c} tags={parsed.tags} onTag={onTag} />
        ))}
        {shown.length === 0 && (
          <p className="text-ink-muted py-4 text-sm">
            No collections match. Change the search, or remove a tag.
          </p>
        )}
      </div>
    </section>
  )
}

/**
 * The collections an org pinned, above its list: the same cards, two to a row, without
 * the tags (they filter the list below, which these sit outside of).
 */
export function PinnedCards({
  owner,
  collections,
}: {
  owner: string
  collections: OrgCollection[]
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {collections.map((c) => (
        <CollectionCard key={c.id} owner={owner} c={c} />
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- Sidebar

function SideHeading({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="text-ink-muted mb-2.5 text-xs font-semibold tracking-wide uppercase">
      {children}
    </h2>
  )
}

export function AboutSection({ bio }: { bio: string }) {
  const html = useMemo(() => renderMarkdown(bio), [bio])
  return (
    <section>
      <SideHeading>About</SideHeading>
      <div className="prose prose-sm max-w-none" dangerouslySetInnerHTML={{ __html: html }} />
    </section>
  )
}

function CopyLine({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div>
      <div className="text-ink-light mb-1 text-xs font-medium">{label}</div>
      <div className="bg-parchment-dark/60 border-rule rounded-control flex items-center gap-1.5 border py-1 pr-1 pl-2.5">
        <code className="text-ink min-w-0 flex-1 bg-transparent p-0 font-mono text-[11px] break-all">
          {text}
        </code>
        <button
          type="button"
          aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className="text-ink-muted hover:text-ink hover:bg-parchment rounded-control flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center transition-colors"
        >
          <Icon name={copied ? 'check' : 'copy'} />
        </button>
      </div>
    </div>
  )
}

export function UseThisData({
  owner,
  example,
  origin,
}: {
  owner: string
  example: OrgCollection | null
  origin: string
}) {
  const { currentUser } = useAppContext()
  // The form offers this org's collections to tick.
  const declare = signedInHref(`/uses/new?from=${encodeURIComponent(owner)}`, !!currentUser)
  return (
    <section id="use" aria-label="Use this data">
      <div className="flex flex-col gap-3">
        {/* The button is the section's name: what's built with the data is listed under Used by. */}
        <div>
          <ButtonLink
            to={declare.to}
            reloadDocument={declare.reload}
            variant="secondary"
            size="sm"
            className="w-full"
          >
            Use this data
          </ButtonLink>
          <p className="text-ink-muted mt-1.5 text-xs">
            Building something with these collections? Declare it to be listed under Used by, and
            get webhooks when they change.
          </p>
        </div>
        {example && (
          <CopyLine
            label="Command line"
            text={`underlay add ${origin.replace(/^https?:\/\//, '')}/${owner}/${example.slug}`}
          />
        )}
        <CopyLine label="API" text={`GET ${origin}/api/accounts/${owner}/collections`} />
        <CopyLine label="AT Protocol" text={`at://did:web:underlay.org:${owner}`} />
        <p className="text-ink-muted text-xs">
          Every version has a permanent id, <code>ul:ver:…</code>, for citation.{' '}
          <Link to="/docs" className="text-link hover:underline">
            Docs
          </Link>
        </p>
      </div>
    </section>
  )
}

/**
 * Uses in the sidebar, under Used by: the org's pins, in its order, as rows, then a link
 * to the tab with everything. Owners and admins also get a link to edit the pins.
 */
export function UsedBySidebar({
  owner,
  pinned,
  total,
  editPins,
}: {
  owner: string
  pinned: UseView[]
  total: number
  editPins: boolean
}) {
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="text-ink-muted text-xs font-semibold tracking-wide uppercase">Used by</h2>
        <Link
          to={`/${owner}?tab=used-by`}
          preventScrollReset
          className="text-link text-[13px] hover:underline"
        >
          All {n(total)}
        </Link>
      </div>
      {pinned.length > 0 && (
        <ul>
          {pinned.map((u) => (
            <UseSideRow key={u.id} use={u} org={owner} />
          ))}
        </ul>
      )}
      {editPins && (
        <p className="mt-2 text-xs">
          <Link to={`/${owner}/settings/page#pinned-uses`} className="text-link hover:underline">
            Edit pins
          </Link>
        </p>
      )}
    </section>
  )
}

export function MembersSection({
  owner,
  members,
  limit,
}: {
  owner: string
  members: OrgMember[]
  limit?: number
}) {
  const shown = limit ? members.slice(0, limit) : members
  return (
    <section>
      <SideHeading>Members</SideHeading>
      <ul className="flex flex-col gap-2">
        {shown.map((m, i) => (
          <li key={`${m.displayName}-${i}`} className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="bg-parchment-dark border-rule flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-xs font-semibold"
            >
              {initials(m.displayName).slice(0, 2)}
            </span>
            <span className="min-w-0 truncate text-sm font-medium">
              {m.displayName}
              {m.you && <span className="text-ink-muted font-normal"> (you)</span>}
            </span>
            {/* Roles, and who is hidden, are shown to the org's own members only. */}
            {m.role && <span className="text-ink-muted ml-auto text-[11px]">{m.role}</span>}
            {m.public === false && <span className="text-ink-muted text-[11px]">hidden</span>}
          </li>
        ))}
      </ul>
      {limit && members.length > limit && (
        <Link
          to={`/${owner}?tab=members`}
          preventScrollReset
          className="text-link mt-2 inline-block text-xs hover:underline"
        >
          All {members.length} members
        </Link>
      )}
    </section>
  )
}

export function ActivityList({
  owner,
  activity,
  limit,
  heading = true,
}: {
  owner: string
  activity: OrgActivity[]
  limit?: number
  heading?: boolean
}) {
  const shown = limit ? activity.slice(0, limit) : activity
  return (
    <section>
      {heading && <SideHeading>Activity</SideHeading>}
      <ol>
        {shown.map((a) => (
          <li
            key={`${a.collectionSlug}@${a.semver}`}
            className="border-rule/60 border-b py-2 text-[13px]"
          >
            <div className="min-w-0">
              <div>
                <Link
                  to={`/${owner}/${a.collectionSlug}`}
                  className="text-ink font-medium hover:underline"
                >
                  {a.collectionName}
                </Link>{' '}
                <span className="text-ink-muted">{a.semver}</span>
              </div>
              <div className="text-ink-muted line-clamp-2 text-xs" title={a.message ?? undefined}>
                {formatDate(a.createdAt)} · {activityLine(a)}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {limit && activity.length > limit && (
        <Link
          to={`/${owner}?tab=activity`}
          preventScrollReset
          className="text-link mt-2 inline-block text-xs hover:underline"
        >
          All activity
        </Link>
      )}
    </section>
  )
}

/** A version's message, or its record count when the message is only the push's default. */
function activityLine(a: OrgActivity): string {
  const records = `${n(a.recordCount)} ${a.recordCount === 1 ? 'record' : 'records'}`
  const first = a.message?.trim().split('\n')[0]?.trim()
  if (!first || /^Push \d+ records?$/.test(first)) return records
  return first
}

export function NoCollections({ member, owner }: { member: boolean; owner: string }) {
  return (
    <EmptyState>
      {member ? (
        <>
          No collections yet.{' '}
          <Link to={`/new?owner=${owner}`} className="text-link hover:underline">
            Create the first one
          </Link>
          .
        </>
      ) : (
        'No public collections yet.'
      )}
    </EmptyState>
  )
}
