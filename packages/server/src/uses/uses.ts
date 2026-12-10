/**
 * Uses (planning: used-by.md): what a person declared they built using collections, and
 * who may see and manage it. Owned like an API key:
 *
 * - Made by a person, always (`madeBy`), and optionally for an org (`organizationId`).
 * - It follows its manager's access (`managedBy`: its maker, until an org admin takes it
 *   over). A use is listed under a collection only while its manager can read that
 *   collection, and its webhooks for a private collection stop when that access ends.
 *   Listing a collection grants nothing.
 * - A private use shows only to its maker, or, made for an org, to that org's members.
 * - A collection a use lists shows only to those who can read it; to anyone else it is
 *   "a private collection".
 *
 * Everything here is per viewer, so nothing is cached.
 */
import { and, eq, inArray, isNull, or } from 'drizzle-orm'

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

/** The roles of several people at once, for checking what each use's manager can read. */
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

/** Whether the viewer sees the use at all. */
export function canSeeUse(v: Viewer, u: Use): boolean {
  if (u.public) return true
  if (u.organizationId) return v.roles.has(u.organizationId)
  return v.userId !== null && v.userId === u.madeBy
}

/**
 * Whether the viewer may edit or delete the use: its manager, and, for a use made for an
 * org, that org's owners and admins. A manager who has left the org it's for no longer
 * manages it: an admin takes it over (takeover.ts).
 */
export function canManageUse(v: Viewer, u: Use): boolean {
  if (u.organizationId) {
    const role = v.roles.get(u.organizationId)
    if (isAdminRole(role)) return true
    return v.userId === u.managedBy && role !== undefined
  }
  return v.userId !== null && v.userId === u.managedBy
}

/**
 * Whether the viewer is the use's manager, the person whose access it follows. Only they set
 * where its webhook sends and see its secret: the deliveries carry news of every collection
 * the manager can read, which an org admin editing the use may not be able to.
 */
export const isManager = (v: Viewer, u: Use) => v.userId !== null && v.userId === u.managedBy

/** Whether a use made for an org has lost its manager (they left), so an admin should claim it. */
export const needsClaim = (u: Use, managerRoles: Map<string, string> | undefined) =>
  !!u.organizationId && !managerRoles?.has(u.organizationId)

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
  /** The org it's made for, if any. */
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
  /** The viewer may edit, delete and take it over. */
  canManage: boolean
  /** The viewer is its manager: they alone set its webhook URL and secret. */
  isManager?: boolean
  /** Its maker left the org it's for: an admin should take it over (managers only). */
  needsClaim?: boolean
  /** Who manages it now, when that isn't its maker (managers only). */
  managedBy?: { name: string } | null
  takenOverAt?: Date | null
  /** Orgs that hid it from their pages (managers only). */
  hiddenBy?: { slug: string; name: string }[]
  /** In an org's Used by list, for its members: the org hid it. */
  hidden?: boolean
  /** Per collection notify flags show only to managers. */
}

/**
 * Uses as a viewer sees them: only those they may see, each with the collections it lists
 * (those the viewer can't read as "a private collection") and, for managers, the notify
 * flags and takeover state. Order follows `rows`.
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
  const people = [...new Set(seen.flatMap((u) => [u.madeBy, u.managedBy]))]
  const names = new Map<string, string>()
  for (const part of chunks(people)) {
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
  const managerRoles = managed.length
    ? await rolesOf(
        db,
        managed.map((u) => u.managedBy),
      )
    : new Map<string, Map<string, string>>()

  return seen.map((u) => {
    const manage = canManageUse(viewer, u)
    const collections = links
      .filter((l) => l.useId === u.id && !l.c.deletedAt)
      .sort((a, b) => a.c.slug.localeCompare(b.c.slug))
      .map((l): UseCollectionView => {
        const flags = manage ? { major: l.major, minor: l.minor, patch: l.patch } : {}
        return canReadCollection(viewer.roles, l.c)
          ? { owner: l.o.slug, slug: l.c.slug, name: l.c.name, public: l.c.public, ...flags }
          : { owner: null, slug: null, name: null, public: false }
      })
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
      collections,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      canManage: manage,
      ...(manage
        ? {
            isManager: isManager(viewer, u),
            needsClaim: needsClaim(u, managerRoles.get(u.managedBy)),
            managedBy:
              u.managedBy === u.madeBy
                ? null
                : { name: names.get(u.managedBy) ?? 'A former member' },
            takenOverAt: u.takenOverAt,
            hiddenBy: hiddenBy.get(u.id) ?? [],
          }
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
 * the viewer can see that lists at least one of `collections` its manager can read. A public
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
  const pairs = parts.flat()
  const visible = pairs.filter((p) => canSeeUse(viewer, p.u))
  if (visible.length === 0) return { uses: [], hidden: new Set() }
  const managers = await rolesOf(
    db,
    visible.map((p) => p.u.managedBy),
  )
  const out = new Map<string, Use>()
  for (const p of visible) {
    const c = byId.get(p.collectionId)!
    if (canReadCollection(managers.get(p.u.managedBy) ?? new Map(), c)) out.set(p.u.id, p.u)
  }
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

/** How many uses its Used by tab lists, for the tab's count. */
export async function collectionUsedByCount(db: Db, viewer: Viewer, c: Collection) {
  return (await collectionUsedBy(db, viewer, c)).uses.length
}

/**
 * Everything built using an org's collections, as the viewer may see it: the org's own
 * uses, other people's, and private ones for members. A use made for the org that lists
 * only other orgs' collections isn't here (it's in Our uses).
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
 * collection of, that the viewer owns or administers, other than the org it's for. Each with
 * whether it is hidden there now.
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

/** Uses a person made or manages (My uses), newest first. */
export async function usesOfPerson(db: Db, userId: string): Promise<Use[]> {
  const rows = await db
    .select()
    .from(schema.uses)
    .where(or(eq(schema.uses.madeBy, userId), eq(schema.uses.managedBy, userId)))
  return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/** Uses made for an org (Our uses), newest first. */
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
