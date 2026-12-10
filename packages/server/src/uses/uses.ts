/**
 * Uses (planning: used-by.md): what people built using collections, and who may see and
 * manage each one. A use has one owner, and acts with that owner's access:
 *
 * - **An org's use** (`organizationId` set) acts as the org: it lists public collections and
 *   the org's own, private ones too, never another org's private collection, whoever
 *   declared it. Its owners and admins manage it, alike; its members see it when private.
 * - **A person's use** (no org) acts as its maker (`madeBy`): it lists public collections
 *   and the private ones they can read, and stops listing (and getting webhooks for) one
 *   when their access ends. Only they see it when private, and manage it.
 *
 * `madeBy` is always who declared it; pages show the owner, and an org's managers also see
 * who declared it. Listing a collection grants nothing. A collection a use lists shows by name only to those who can read it; to anyone
 * else it is "a private collection".
 *
 * Everything here is per viewer, so nothing is cached.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'

import type { Principal } from '../api/access.js'
import { capRole, reachesOrg } from '../api/access.js'
import { chunks } from '../db/chunks.js'
import * as schema from '../db/schema.js'
import { deleteOrgAvatars } from '../lib/avatars.js'
import type { Db, Ports } from '../ports.js'
import { useImageOwner } from './social-image.js'

export type Use = typeof schema.uses.$inferSelect
type Collection = typeof schema.collections.$inferSelect
type Org = typeof schema.organization.$inferSelect

/** A use's name, description and link, in characters. */
export const MAX_USE_NAME = 100
export const MAX_USE_DESCRIPTION = 500
export const MAX_USE_LINK = 500
/** Collections one use may list. */
export const MAX_USE_COLLECTIONS = 50
/** Uses an org may pin under Used by on its page. */
export const MAX_PINNED_USES = 8
/** Uses one person may make: well past real use, and a ceiling on Used by spam. */
export const MAX_USES_PER_PERSON = 200

export const BUMPS = ['major', 'minor', 'patch'] as const
export type Bump = (typeof BUMPS)[number]

/** Who is looking: a person and their org roles, or nobody. */
export interface Viewer {
  userId: string | null
  /** org id → role, for the orgs this caller acts in. */
  roles: Map<string, string>
}

export const anonymous: Viewer = { userId: null, roles: new Map() }

/**
 * The caller as a viewer of uses. A key confined to some collections sees what the public
 * sees; a key made for one org acts in that org only, with its holder's role capped by
 * its scope, as everywhere else.
 */
export async function viewerOf(db: Db, p: Principal | null): Promise<Viewer> {
  if (!p) return anonymous
  if (p.collectionIds) return { userId: null, roles: new Map() }
  if (p.orgId) return { userId: null, roles: new Map([[p.orgId, capRole(p, 'owner')!]]) }
  const rows = await db
    .select({ org: schema.member.organizationId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, p.userId))
  const roles = new Map<string, string>()
  for (const r of rows) if (reachesOrg(p, r.org)) roles.set(r.org, capRole(p, r.role)!)
  return { userId: p.userId, roles }
}

/** The org roles of several people at once. */
export async function rolesOf(
  db: Db,
  userIds: string[],
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>()
  for (const id of userIds) out.set(id, new Map())
  for (const part of chunks([...new Set(userIds)])) {
    const rows = await db
      .select({
        user: schema.member.userId,
        org: schema.member.organizationId,
        role: schema.member.role,
      })
      .from(schema.member)
      .where(inArray(schema.member.userId, part))
    for (const r of rows) out.get(r.user)?.set(r.org, r.role)
  }
  return out
}

const isAdminRole = (role: string | undefined) => role === 'owner' || role === 'admin'

/** Whether someone with these roles can read the collection. */
export const canReadCollection = (roles: Map<string, string>, c: Collection) =>
  !c.deletedAt && (c.public || roles.has(c.organizationId))

// --- The owner's access -----------------------------------------------------------------

/** What a use's owner can do with a collection: read it, and whether it's one of theirs. */
export interface OwnerAccess {
  /** The owner can read it, so the use may list it and get its webhooks. */
  reads: (u: Use, c: Collection) => boolean
  /** The owner is a member of its org, so sees its full counts, not only the public ones. */
  member: (u: Use, c: Collection) => boolean
}

/**
 * The access of these uses' owners: an org's use acts as the org (public collections and its
 * own), a person's as its maker. Loads the makers' memberships for the personal ones.
 */
export async function ownerAccess(db: Db, uses: Use[]): Promise<OwnerAccess> {
  const people = await rolesOf(
    db,
    uses.filter((u) => !u.organizationId).map((u) => u.madeBy),
  )
  const member = (u: Use, c: Collection) =>
    u.organizationId
      ? c.organizationId === u.organizationId
      : !!people.get(u.madeBy)?.has(c.organizationId)
  return { reads: (u, c) => !c.deletedAt && (c.public || member(u, c)), member }
}

/**
 * Whether a use owned by `orgId` (null: by the person with `roles`) may list the collection.
 * For declaring and changing a use, before the row exists.
 */
export const ownerCanList = (orgId: string | null, roles: Map<string, string>, c: Collection) =>
  orgId ? !c.deletedAt && (c.public || c.organizationId === orgId) : canReadCollection(roles, c)

/** Whether the viewer sees the use at all. */
export function canSeeUse(v: Viewer, u: Use): boolean {
  if (u.public) return true
  if (u.organizationId) return v.roles.has(u.organizationId)
  return v.userId !== null && v.userId === u.madeBy
}

/** Whether the viewer may edit or delete the use: its org's owners and admins, or its maker. */
export function canManageUse(v: Viewer, u: Use): boolean {
  if (u.organizationId) return isAdminRole(v.roles.get(u.organizationId))
  return v.userId !== null && v.userId === u.madeBy
}

// --- The shape pages and the API show ----------------------------------------------------

export interface UseCollectionView {
  /** null when the viewer can't read it: "a private collection". */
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
  /** The org that owns it, if any; otherwise its maker does. */
  org: {
    slug: string
    name: string
    avatarUrl: string | null
    coverColor: string | null
  } | null
  /** The person who declared it. */
  madeBy: { name: string }
  collections: UseCollectionView[]
  createdAt: Date
  updatedAt: Date
  /** The viewer may edit and delete it. */
  canManage: boolean
  /** The viewer declared it (managers only): only its maker makes an org's use theirs. */
  madeByYou?: boolean
  /** Orgs that hid it from their pages (managers only). */
  hiddenBy?: { slug: string; name: string }[]
  /** In an org's Used by list, for its members: the org hid it. */
  hidden?: boolean
}

/**
 * Uses as a viewer sees them: only those they may see, each with the collections it lists
 * (those the viewer can't read as "a private collection", after the named ones) and, for
 * those who manage it, the notify flags and which orgs hid it. Order follows `rows`.
 */
export async function useViews(db: Db, viewer: Viewer, rows: Use[]): Promise<UseView[]> {
  const seen = rows.filter((u) => canSeeUse(viewer, u))
  if (seen.length === 0) return []
  const ids = seen.map((u) => u.id)

  const links: {
    useId: string
    c: Collection
    o: Org
    major: boolean
    minor: boolean
    patch: boolean
  }[] = []
  for (const part of chunks(ids)) {
    links.push(
      ...(await db
        .select({
          useId: schema.useCollections.useId,
          c: schema.collections,
          o: schema.organization,
          major: schema.useCollections.major,
          minor: schema.useCollections.minor,
          patch: schema.useCollections.patch,
        })
        .from(schema.useCollections)
        .innerJoin(
          schema.collections,
          eq(schema.collections.id, schema.useCollections.collectionId),
        )
        .innerJoin(
          schema.organization,
          eq(schema.organization.id, schema.collections.organizationId),
        )
        .where(inArray(schema.useCollections.useId, part))),
    )
  }
  const orgIds = [...new Set(seen.map((u) => u.organizationId).filter((x): x is string => !!x))]
  const orgs = new Map<string, Org>()
  for (const part of chunks(orgIds)) {
    for (const o of await db
      .select()
      .from(schema.organization)
      .where(inArray(schema.organization.id, part)))
      orgs.set(o.id, o)
  }
  const names = new Map<string, string>()
  for (const part of chunks([...new Set(seen.map((u) => u.madeBy))])) {
    for (const p of await db
      .select({ id: schema.user.id, name: schema.user.name })
      .from(schema.user)
      .where(inArray(schema.user.id, part)))
      names.set(p.id, p.name)
  }
  const managed = seen.filter((u) => canManageUse(viewer, u))
  const hiddenBy = new Map<string, { slug: string; name: string }[]>()
  for (const part of chunks(managed.map((u) => u.id))) {
    for (const h of await db
      .select({
        useId: schema.useHides.useId,
        slug: schema.organization.slug,
        name: schema.organization.name,
      })
      .from(schema.useHides)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.useHides.organizationId))
      .where(inArray(schema.useHides.useId, part))) {
      hiddenBy.set(h.useId, [...(hiddenBy.get(h.useId) ?? []), { slug: h.slug, name: h.name }])
    }
  }

  return seen.map((u) => {
    const manage = canManageUse(viewer, u)
    const flags = (l: (typeof links)[number]) =>
      manage ? { major: l.major, minor: l.minor, patch: l.patch } : {}
    const mine = links.filter((l) => l.useId === u.id && !l.c.deletedAt)
    // Named ones by name; those the viewer can't read after, so their place says nothing.
    const named = mine
      .filter((l) => canReadCollection(viewer.roles, l.c))
      .sort((a, b) => `${a.o.slug}/${a.c.slug}`.localeCompare(`${b.o.slug}/${b.c.slug}`))
      .map((l): UseCollectionView => ({
        owner: l.o.slug,
        slug: l.c.slug,
        name: l.c.name,
        public: l.c.public,
        ...flags(l),
      }))
    const unnamed = mine
      .filter((l) => !canReadCollection(viewer.roles, l.c))
      .map((): UseCollectionView => ({ owner: null, slug: null, name: null, public: false }))
    const org = u.organizationId ? orgs.get(u.organizationId) : undefined
    return {
      id: u.id,
      name: u.name,
      description: u.description,
      link: u.link,
      imageUrl: u.imageUrl,
      imageSource: u.imageSource,
      public: u.public,
      declaredIn: u.declaredIn,
      org: org
        ? { slug: org.slug, name: org.name, avatarUrl: org.avatarUrl, coverColor: org.coverColor }
        : null,
      madeBy: { name: names.get(u.madeBy) ?? 'A former member' },
      collections: [...named, ...unnamed],
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      canManage: manage,
      ...(manage
        ? { madeByYou: viewer.userId === u.madeBy, hiddenBy: hiddenBy.get(u.id) ?? [] }
        : {}),
    }
  })
}

// --- Used by -------------------------------------------------------------------------------

/** What a Used by list holds: the uses, and which of them the org hid (members only). */
export interface UsedBy {
  uses: Use[]
  /** Ids of third parties' uses the org hid; empty for anyone but its members. */
  hidden: Set<string>
}

/** Third parties' uses an org hid from its page and its collections. */
export async function hiddenIn(db: Db, orgId: string): Promise<Set<string>> {
  const rows = await db
    .select({ useId: schema.useHides.useId })
    .from(schema.useHides)
    .where(eq(schema.useHides.organizationId, orgId))
  return new Set(rows.map((r) => r.useId))
}

/**
 * The uses listed under some of one org's collections, as the viewer may see them: each use
 * the viewer can see that lists at least one of `collections` its owner can read. A public
 * use is listed whether or not the viewer can read the collection (private ones show as a
 * count; used-by.md, decided 2026-12-10). Third parties' uses the org hid are left out, except
 * for its members, who get them marked. Newest first.
 */
async function usedByAmong(
  db: Db,
  viewer: Viewer,
  orgId: string,
  collections: Collection[],
): Promise<UsedBy> {
  const live = collections.filter((c) => !c.deletedAt)
  if (live.length === 0) return { uses: [], hidden: new Set() }
  const byId = new Map(live.map((c) => [c.id, c]))
  const [parts, hides] = await Promise.all([
    Promise.all(
      chunks(live.map((c) => c.id)).map((part) =>
        db
          .select({ u: schema.uses, collectionId: schema.useCollections.collectionId })
          .from(schema.useCollections)
          .innerJoin(schema.uses, eq(schema.uses.id, schema.useCollections.useId))
          .where(inArray(schema.useCollections.collectionId, part)),
      ),
    ),
    hiddenIn(db, orgId),
  ])
  const visible = parts.flat().filter((p) => canSeeUse(viewer, p.u))
  if (visible.length === 0) return { uses: [], hidden: new Set() }
  const owners = await ownerAccess(
    db,
    visible.map((p) => p.u),
  )
  const out = new Map<string, Use>()
  for (const p of visible) if (owners.reads(p.u, byId.get(p.collectionId)!)) out.set(p.u.id, p.u)
  const isHidden = (u: Use) => hides.has(u.id) && u.organizationId !== orgId
  const member = viewer.roles.has(orgId)
  const uses = [...out.values()]
    .filter((u) => member || !isHidden(u))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  return { uses, hidden: new Set(member ? uses.filter(isHidden).map((u) => u.id) : []) }
}

/** Uses listed under one collection (its Used by tab). */
export async function collectionUsedBy(db: Db, viewer: Viewer, c: Collection): Promise<UsedBy> {
  return usedByAmong(db, viewer, c.organizationId, [c])
}

/**
 * How many uses a collection's Used by tab lists for the viewer: the rules of
 * `collectionUsedBy`, in one query, for the count every collection page shows.
 */
export async function collectionUsedByCount(db: Db, viewer: Viewer, c: Collection) {
  if (c.deletedAt) return 0
  const orgs = [...viewer.roles.keys()]
  const inOrgs = (col: unknown) =>
    orgs.length
      ? sql`${col} in (${sql.join(
          orgs.map((o) => sql`${o}`),
          sql`, `,
        )})`
      : sql`0`
  const u = schema.uses
  // The viewer sees it: public, theirs, or their org's.
  const sees = sql`(${u.public} = 1 or ${inOrgs(u.organizationId)} or (${u.organizationId} is null and ${u.madeBy} = ${viewer.userId ?? ''}))`
  // Its owner reads the collection: it's public, the use is its org's, or its maker is a member.
  const reads = c.public
    ? sql`1`
    : sql`(${u.organizationId} = ${c.organizationId} or (${u.organizationId} is null and exists (select 1 from ${schema.member} where ${schema.member.userId} = ${u.madeBy} and ${schema.member.organizationId} = ${c.organizationId})))`
  // Hidden by the collection's org: left out, unless it's the org's own or the viewer a member.
  const shown = viewer.roles.has(c.organizationId)
    ? sql`1`
    : sql`(${u.organizationId} is not null and ${u.organizationId} = ${c.organizationId} or not exists (select 1 from ${schema.useHides} where ${schema.useHides.organizationId} = ${c.organizationId} and ${schema.useHides.useId} = ${u.id}))`
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.useCollections)
    .innerJoin(u, eq(u.id, schema.useCollections.useId))
    .where(and(eq(schema.useCollections.collectionId, c.id), sees, reads, shown))
  return Number(row?.n ?? 0)
}

/**
 * Everything built using an org's collections, as the viewer may see it: the org's own
 * uses, other people's, and private ones for members. An org's use that lists only other
 * orgs' collections isn't here (it's in Our uses).
 */
export async function orgUsedBy(db: Db, viewer: Viewer, orgId: string): Promise<UsedBy> {
  const cs = await db
    .select()
    .from(schema.collections)
    .where(and(eq(schema.collections.organizationId, orgId), isNull(schema.collections.deletedAt)))
  return usedByAmong(db, viewer, orgId, cs)
}

/** The org's pins, in its order, that this viewer sees in its Used by list; never hidden ones. */
export function pinnedAmong(pins: string[] | null, list: UsedBy): Use[] {
  const byId = new Map(list.uses.map((u) => [u.id, u]))
  return (pins ?? [])
    .filter((id) => !list.hidden.has(id))
    .map((id) => byId.get(id))
    .filter((u): u is Use => !!u)
}

/** Views of a list, those the org hid marked `hidden` (its members see them). */
export async function usedByViews(db: Db, viewer: Viewer, list: UsedBy): Promise<UseView[]> {
  const views = await useViews(db, viewer, list.uses)
  return views.map((v) => (list.hidden.has(v.id) ? { ...v, hidden: true } : v))
}

/**
 * The orgs whose page a use shows on that the viewer can hide it from: those it lists a
 * collection of, that the viewer owns or administers, other than the org that owns it. Each
 * with whether it is hidden there now.
 */
export async function hideableFrom(
  db: Db,
  viewer: Viewer,
  u: Use,
): Promise<{ slug: string; name: string; hidden: boolean }[]> {
  const admin = [...viewer.roles].filter(([, r]) => isAdminRole(r)).map(([id]) => id)
  if (admin.length === 0) return []
  const orgs = await db
    .selectDistinct({
      id: schema.organization.id,
      slug: schema.organization.slug,
      name: schema.organization.name,
    })
    .from(schema.useCollections)
    .innerJoin(schema.collections, eq(schema.collections.id, schema.useCollections.collectionId))
    .innerJoin(schema.organization, eq(schema.organization.id, schema.collections.organizationId))
    .where(and(eq(schema.useCollections.useId, u.id), isNull(schema.collections.deletedAt)))
  const mine = orgs.filter((o) => admin.includes(o.id) && o.id !== u.organizationId)
  if (mine.length === 0) return []
  const hides = await db
    .select({ org: schema.useHides.organizationId })
    .from(schema.useHides)
    .where(eq(schema.useHides.useId, u.id))
  const hidden = new Set(hides.map((h) => h.org))
  return mine
    .map((o) => ({ slug: o.slug, name: o.name, hidden: hidden.has(o.id) }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The uses a person declared (My uses), theirs and their orgs', newest first. */
export async function usesOfPerson(db: Db, userId: string): Promise<Use[]> {
  const rows = await db.select().from(schema.uses).where(eq(schema.uses.madeBy, userId))
  return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/** An org's uses (Our uses), newest first. */
export async function usesOfOrg(db: Db, orgId: string): Promise<Use[]> {
  const rows = await db.select().from(schema.uses).where(eq(schema.uses.organizationId, orgId))
  return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/**
 * What deleted uses leave outside their rows: others' stars on them (stars have no key to
 * the target) and their images in the public bucket. Call after the rows are gone.
 */
export async function forgetUses(ports: Ports, useIds: string[]): Promise<void> {
  if (useIds.length === 0) return
  for (const part of chunks(useIds))
    await ports.db
      .delete(schema.stars)
      .where(and(eq(schema.stars.kind, 'use'), inArray(schema.stars.targetId, part)))
  for (const id of useIds) await deleteOrgAvatars(ports.publicAssets, useImageOwner(id))
}
