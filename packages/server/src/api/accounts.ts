/**
 * The signed-in user's account and the orgs they own (v1's `src/api/accounts.ts`
 * shapes, which the UI calls):
 *
 *   GET    /api/accounts/me                       profile and memberships
 *   DELETE /api/accounts/me                       {confirmEmail}
 *   GET    /api/accounts/me/sessions              signed-in devices
 *   DELETE /api/accounts/me/sessions/:id
 *   GET    /api/accounts/available-kf-orgs        KF orgs a new org may link to
 *   POST   /api/accounts/invitations/accept       {token}: an invitation id
 *   PATCH  /api/accounts/:slug                    org profile and page (owners and admins: session
 *                                                 or admin key; slug and KF account: owners)
 *   DELETE /api/accounts/:slug                    an org (owners: session or admin key)
 *
 * Sessions, invitation acceptance and the guards on deletion are new in v2;
 * the UI called the first two, but v1 never served them.
 *
 * Deleting an org cascades to its collections in this schema, so an org that
 * still holds collections is refused: delete or transfer them first.
 */
import { and, count, eq, inArray, isNull, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import { NO_KF_ACCOUNT } from '../auth/auth.js'
import { isUniqueViolation } from '../db/errors.js'
import * as schema from '../db/schema.js'
import { refreshAddress } from '../lib/addresses.js'
import { deleteOrgAvatars } from '../lib/avatars.js'
import { validateOrgSlug } from '../lib/slug.js'
import { forgetUses } from '../uses/uses.js'
import { isAdmin, jsonError, manageRole, roleOfUser } from './access.js'

/**
 * The calling user, for account routes: a session or an unscoped personal key
 * (write routes refuse read keys). Collection-scoped and org-owned keys, and a
 * person's key made for one organization, are not a user, as in v1's
 * requireUnscopedKey.
 */
export function requireUser(c: Context<AppEnv>, write: boolean): string | Response {
  const p = c.var.principal
  if (!p) return jsonError(c, 401, 'Authentication required')
  if (p.collectionIds || p.orgId || p.onlyOrgId)
    return jsonError(c, 403, 'This key cannot manage accounts')
  if (write && p.scope === 'read') return jsonError(c, 403, 'Read-only key')
  return p.userId
}

export async function orgBySlug(c: Context<AppEnv>, slug: string) {
  const [org] = await c.var.ports.db
    .select()
    .from(schema.organization)
    .where(eq(schema.organization.slug, slug))
    .limit(1)
  return org ?? null
}

/** Collections an org still holds (soft-deleted ones excluded). */
async function collectionCount(c: Context<AppEnv>, orgId: string) {
  const [row] = await c.var.ports.db
    .select({ n: count() })
    .from(schema.collections)
    .where(and(eq(schema.collections.organizationId, orgId), isNull(schema.collections.deletedAt)))
  return row?.n ?? 0
}

/** 422/409 for a slug change, or null when `slug` is free for org `orgId`. */
async function slugProblem(c: Context<AppEnv>, slug: unknown, orgId: string) {
  const err = validateOrgSlug(slug)
  if (err) return jsonError(c, 422, err)
  const taken = await orgBySlug(c, slug as string)
  if (taken && taken.id !== orgId) return jsonError(c, 409, 'That slug is already taken')
  return null
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const strOrNull = (v: unknown) => (v === null ? null : str(v))

/** The org page's free-text fields and their length caps. */
const PROFILE_TEXT = [
  ['bio', 5000],
  ['website', 300],
  ['tagline', 160],
  ['location', 100],
  ['provenanceNote', 300],
] as const

/** Collections an org may pin to its page. */
export const MAX_PINNED = 4
/** An organization's display name, in characters. */
export const MAX_DISPLAY_NAME = 100

export function accountRoutes() {
  const app = new Hono<AppEnv>()

  app.get('/api/accounts/me', async (c) => {
    const userId = requireUser(c, false)
    if (userId instanceof Response) return userId
    const { db } = c.var.ports
    const [u] = await db.select().from(schema.user).where(eq(schema.user.id, userId)).limit(1)
    if (!u) return jsonError(c, 404, 'User not found')
    const orgs = await db
      .select({
        organizationId: schema.member.organizationId,
        role: schema.member.role,
        slug: schema.organization.slug,
        name: schema.organization.name,
      })
      .from(schema.member)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
      .where(eq(schema.member.userId, u.id))
    return c.json({
      id: u.id,
      name: u.name,
      email: u.email,
      image: u.image,
      displayName: u.name,
      createdAt: u.createdAt,
      orgs,
    })
  })

  app.delete('/api/accounts/me', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    // Deleting the account takes a session or an admin key, as org deletion does (capRole).
    if (c.var.principal?.scope === 'read' || c.var.principal?.scope === 'write')
      return jsonError(c, 403, 'Deleting an account needs a session or an admin key')
    const body = (await c.req.json().catch(() => null)) as { confirmEmail?: unknown } | null
    const { db } = c.var.ports
    const [u] = await db
      .select({ email: schema.user.email })
      .from(schema.user)
      .where(eq(schema.user.id, userId))
      .limit(1)
    if (!u) return jsonError(c, 404, 'Account not found')
    if (body?.confirmEmail !== u.email) {
      return jsonError(c, 422, 'Email confirmation does not match')
    }
    // An org always keeps an owner (org-members.ts): its memberships go with the account.
    const sole = await db
      .select({ slug: schema.organization.slug })
      .from(schema.member)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
      .where(
        and(
          eq(schema.member.userId, userId),
          eq(schema.member.role, 'owner'),
          sql`(SELECT count(*) FROM ${schema.member} AS others WHERE others.organization_id = ${schema.member.organizationId} AND others.role = 'owner') = 1`,
        ),
      )
    if (sole.length)
      return jsonError(
        c,
        409,
        `You are the only owner of ${sole.map((o) => o.slug).join(', ')}. Make someone else an owner, or delete the organization, first.`,
        { orgs: sole.map((o) => o.slug) },
      )
    // Members, sessions, accounts and sent invitations cascade from the user row. Uses they
    // made for no org go with them; those for an org stay, for its admins to take over.
    const gone = await db
      .select({ id: schema.uses.id })
      .from(schema.uses)
      .where(and(eq(schema.uses.madeBy, userId), isNull(schema.uses.organizationId)))
    await db.batch([
      db.delete(schema.apikey).where(eq(schema.apikey.referenceId, userId)),
      db
        .delete(schema.uses)
        .where(and(eq(schema.uses.madeBy, userId), isNull(schema.uses.organizationId))),
      db.delete(schema.user).where(eq(schema.user.id, userId)),
    ])
    await forgetUses(
      c.var.ports,
      gone.map((u) => u.id),
    )
    return c.json({ ok: true })
  })

  app.get('/api/accounts/me/sessions', async (c) => {
    const p = c.var.principal
    if (!p || p.scope !== 'session') return jsonError(c, 401, 'Sign in to see your sessions')
    const rows = await c.var.ports.db
      .select({
        id: schema.session.id,
        userAgent: schema.session.userAgent,
        ipAddress: schema.session.ipAddress,
        createdAt: schema.session.createdAt,
        expiresAt: schema.session.expiresAt,
      })
      .from(schema.session)
      .where(eq(schema.session.userId, p.userId))
    const now = Date.now()
    return c.json(
      rows
        .filter((s) => s.expiresAt.getTime() > now)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((s) => ({ ...s, current: s.id === p.sessionId })),
    )
  })

  app.delete('/api/accounts/me/sessions/:id', async (c) => {
    const p = c.var.principal
    if (!p || p.scope !== 'session') return jsonError(c, 401, 'Sign in to manage your sessions')
    const gone = await c.var.ports.db
      .delete(schema.session)
      .where(and(eq(schema.session.id, c.req.param('id')), eq(schema.session.userId, p.userId)))
      .returning({ id: schema.session.id })
    if (!gone.length) return jsonError(c, 404, 'Session not found')
    return c.json({ ok: true })
  })

  app.get('/api/accounts/available-kf-orgs', async (c) => {
    const userId = requireUser(c, false)
    if (userId instanceof Response) return userId
    return c.json((await c.var.kf?.orgs(userId)) ?? [])
  })

  app.post('/api/accounts/invitations/accept', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null
    const token = str(body?.token)
    if (!token) return jsonError(c, 400, 'token is required')
    const { db } = c.var.ports
    const [inv] = await db
      .select({ invitation: schema.invitation, orgSlug: schema.organization.slug })
      .from(schema.invitation)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.invitation.organizationId))
      .where(eq(schema.invitation.id, token))
      .limit(1)
    const [u] = await db.select().from(schema.user).where(eq(schema.user.id, userId)).limit(1)
    // One answer for missing, used, expired and someone else's: the token reveals nothing.
    if (
      !inv ||
      !u ||
      inv.invitation.status !== 'pending' ||
      inv.invitation.expiresAt.getTime() < Date.now() ||
      inv.invitation.email.trim().toLowerCase() !== u.email.trim().toLowerCase()
    ) {
      return jsonError(c, 404, 'Invitation is invalid or expired.')
    }
    // The address the invitation went to is still theirs.
    const address = await refreshAddress(db, c.var.kf, userId)
    if (address === 'moved') return jsonError(c, 404, 'Invitation is invalid or expired.')
    if (address === 'unknown')
      return jsonError(c, 503, 'Your email address could not be confirmed. Try again in a minute.')
    const existing = await roleOfUser(db, inv.invitation.organizationId, userId)
    await db.batch([
      db
        .update(schema.invitation)
        .set({ status: 'accepted' })
        .where(eq(schema.invitation.id, inv.invitation.id)),
      ...(existing
        ? []
        : [
            db
              .insert(schema.member)
              .values({
                organizationId: inv.invitation.organizationId,
                userId,
                role: inv.invitation.role ?? 'member',
              })
              .onConflictDoNothing(),
          ]),
    ])
    return c.json({ ok: true, orgSlug: inv.orgSlug })
  })

  app.patch('/api/accounts/:slug', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    // An owner or admin acting with a session or an admin key (a write key acts as a
    // member), or a KF admin (access.ts manageRole).
    const { role, member } = await manageRole(c, org.id)
    if (!isAdmin(role)) {
      return jsonError(c, 403, 'Must be an owner or admin to update the organization')
    }
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>
    // The slug moves every URL and did:web, and the KF account is what the org is counted
    // against: those stay with owners.
    if ((body.slug !== undefined || body.kfOrgId !== undefined) && role !== 'owner') {
      return jsonError(c, 403, "Must be an owner to change the organization's slug or KF account")
    }
    if (body.slug !== undefined) {
      const bad = await slugProblem(c, body.slug, org.id)
      if (bad) return bad
    }
    // /api/kf/summary trusts kfOrgId, so a caller may set only one of their own KF orgs.
    // An org keeps a KF account: it may move to another, never to none.
    const kfOrgId = strOrNull(body.kfOrgId)
    if (kfOrgId !== undefined && !kfOrgId) return jsonError(c, 422, NO_KF_ACCOUNT)
    if (kfOrgId && !(await c.var.kf?.entitled(userId, kfOrgId))) {
      return jsonError(c, 403, 'You are not a member of that KF organization')
    }
    const set: Partial<typeof schema.organization.$inferInsert> = {}
    // The page's text fields: trimmed, empty means none, and each has a length cap.
    for (const [key, max] of PROFILE_TEXT) {
      const v = strOrNull(body[key])
      if (v === undefined) continue
      const t = v?.trim() ?? ''
      if (t.length > max) return jsonError(c, 422, `${key} must be at most ${max} characters`)
      // The page links to it, so nothing but a web address (never `javascript:`).
      if (key === 'website' && t && !/^https?:\/\/[^\s]+$/i.test(t))
        return jsonError(c, 422, 'website must start with http:// or https://')
      set[key] = t || null
    }
    const cover = strOrNull(body.coverColor)
    if (cover !== undefined) {
      if (cover && !/^#[0-9a-fA-F]{6}$/.test(cover))
        return jsonError(c, 422, 'coverColor must be a color like #22394f')
      set.coverColor = cover ? cover.toLowerCase() : null
    }
    if (body.coverTint !== undefined) {
      if (typeof body.coverTint !== 'boolean')
        return jsonError(c, 422, 'coverTint must be true or false')
      set.coverTint = body.coverTint
    }
    if (body.pinned !== undefined) {
      // Pins are chosen from the collections the org's members see, private ones too: a KF
      // admin who isn't a member sees only the public ones, so would drop the others.
      if (!member)
        return jsonError(c, 403, 'Join the organization to change its pinned collections')
      const pinned = body.pinned
      if (
        !Array.isArray(pinned) ||
        pinned.length > MAX_PINNED ||
        pinned.some((id) => typeof id !== 'string') ||
        new Set(pinned).size !== pinned.length
      ) {
        return jsonError(c, 422, `pinned must be up to ${MAX_PINNED} collection ids`)
      }
      if (pinned.length) {
        const own = await c.var.ports.db
          .select({ id: schema.collections.id })
          .from(schema.collections)
          .where(
            and(
              eq(schema.collections.organizationId, org.id),
              inArray(schema.collections.id, pinned as string[]),
              isNull(schema.collections.deletedAt),
            ),
          )
        if (own.length !== pinned.length)
          return jsonError(c, 422, "pinned may name only this organization's collections")
      }
      set.pinned = pinned as string[]
    }
    if (str(body.slug) !== undefined) set.slug = str(body.slug)!
    if (body.displayName !== undefined) {
      // It heads the org's pages and invitation emails' subjects.
      const name = typeof body.displayName === 'string' ? body.displayName.trim() : ''
      if (!name) return jsonError(c, 422, 'displayName must not be empty')
      if (name.length > MAX_DISPLAY_NAME)
        return jsonError(c, 422, `displayName must be at most ${MAX_DISPLAY_NAME} characters`)
      // oxlint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(name))
        return jsonError(c, 422, 'displayName must not contain control characters')
      set.name = name
    }
    if (kfOrgId !== undefined) set.kfOrgId = kfOrgId || null
    if (Object.keys(set).length) {
      try {
        await c.var.ports.db
          .update(schema.organization)
          .set(set)
          .where(eq(schema.organization.id, org.id))
      } catch (err) {
        // Another org took the slug since slugProblem checked it.
        if (isUniqueViolation(err)) return jsonError(c, 409, 'That slug is already taken')
        throw err
      }
      // Each collection.json names its owner by slug and name (spec 11.1).
      if (set.slug !== undefined || set.name !== undefined)
        await c.var.ports.jobs.enqueue({ type: 'collection.info.org', organizationId: org.id })
    }
    return c.json({ ok: true, slug: set.slug ?? org.slug })
  })

  app.delete('/api/accounts/:slug', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    // An owner acting with a session or an admin key (a write key acts as a member), or a
    // KF admin (access.ts manageRole).
    if ((await manageRole(c, org.id)).role !== 'owner') {
      return jsonError(c, 403, 'Must be an owner to delete the organization')
    }
    const held = await collectionCount(c, org.id)
    if (held) {
      return jsonError(
        c,
        409,
        `This organization still holds ${held} collection${held === 1 ? '' : 's'}. Delete or transfer them first.`,
      )
    }
    // Members, invitations, locations, placements and uses made for it cascade from the org row.
    const { db } = c.var.ports
    const uses = await db
      .select({ id: schema.uses.id })
      .from(schema.uses)
      .where(eq(schema.uses.organizationId, org.id))
    await db.batch([
      db.delete(schema.apikey).where(eq(schema.apikey.referenceId, org.id)),
      db.delete(schema.organization).where(eq(schema.organization.id, org.id)),
    ])
    await deleteOrgAvatars(c.var.ports.publicAssets, org.id)
    await forgetUses(
      c.var.ports,
      uses.map((u) => u.id),
    )
    return c.json({ ok: true })
  })

  return app
}
