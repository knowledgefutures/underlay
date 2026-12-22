/**
 * Adding members to an org by email, without an invitation (lib/pending-members.ts):
 *
 *   POST   /api/accounts/:slug/members              {email, role?: member|admin}
 *   GET    /api/accounts/:slug/members/pending      adds waiting for a first sign-in
 *   DELETE /api/accounts/:slug/members/pending/:id
 *   POST   /api/accounts/:slug/invitations/:id/email  have KF Auth email an invitation
 *
 * And the roster, in place of better-auth's organization routes (app.ts closes those), so
 * every check goes through access.ts:
 *
 *   GET    /api/accounts/:slug/roster               {viewer, members, invitations}: members
 *                                                   and KF admins
 *   PATCH  /api/accounts/:slug/members/:memberId    {role}: owners and admins; an owner's
 *                                                   role, or making one, takes an owner
 *   DELETE /api/accounts/:slug/members/:memberId    remove someone (owners and admins; an
 *                                                   owner, by an owner), or leave (your own)
 *   POST   /api/accounts/:slug/invitations          {email, role}: inviting an owner takes one
 *   DELETE /api/accounts/:slug/invitations/:id      cancel a pending invitation
 *
 * An org always keeps an owner: the last one can't leave, be removed or step down. That
 * check is part of the write itself, so two at once can't both get past it.
 *
 * Email goes through KF Auth (auth/kf.ts invite, lib/org-emails.ts): an invitation's link
 * signs the person in and lands on its accept page; someone added without an account gets
 * a link that signs them in, which makes them a member. A failed email never undoes an add
 * or an invitation: the response says it wasn't sent.
 *
 * Owners and admins, by session or an admin key, and KF admins (access.ts manageRole);
 * adding an admin takes an owner. An owner is never added this way: that role comes with an
 * invitation the person accepts.
 */
import { and, eq, ne, or, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'

import type { AppEnv } from '../app.js'
import type { KfInvite, KfInviteResult } from '../auth/kf.js'
import * as schema from '../db/schema.js'
import { accountWithAddress, normalizeEmail } from '../lib/addresses.js'
import { addedEmail, invitationEmail } from '../lib/org-emails.js'
import { looksLikeEmail } from '../lib/pending-members.js'
import { isAdmin, isOrgRole, jsonError, manageRole, memberRole, roleOfUser } from './access.js'
import { orgBySlug, requireUser } from './accounts.js'

const ROLES = ['member', 'admin'] as const

/** How long an invitation stays open: better-auth's default, which made them before. */
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000
/** Pending invitations an org may have at once (better-auth's default limit). */
const MAX_PENDING_INVITATIONS = 100
const LAST_OWNER = 'An organization keeps at least one owner'

type Org = typeof schema.organization.$inferSelect

/** The org and the caller's role in it, when they may manage members; else the error. */
async function managedOrg(
  c: Context<AppEnv>,
  write: boolean,
): Promise<{ org: Org; role: string; userId: string } | Response> {
  const userId = requireUser(c, write)
  if (userId instanceof Response) return userId
  const org = await orgBySlug(c, c.req.param('slug') ?? '')
  if (!org) return jsonError(c, 404, 'Organization not found')
  const { role } = await manageRole(c, org.id)
  if (!isAdmin(role)) return jsonError(c, 403, 'Must be an owner or admin to manage members')
  return { org, role: role!, userId }
}

/**
 * SQL: the member row may lose its owner role, because it isn't an owner or the org has
 * another. Inside the UPDATE or DELETE, so the count and the write are one statement.
 */
function notLastOwner(orgId: string) {
  return or(
    ne(schema.member.role, 'owner'),
    sql`(SELECT count(*) FROM ${schema.member} WHERE ${schema.member.organizationId} = ${orgId} AND ${schema.member.role} = 'owner') > 1`,
  )
}

async function memberById(c: Context<AppEnv>, orgId: string, memberId: string) {
  const [m] = await c.var.ports.db
    .select()
    .from(schema.member)
    .where(and(eq(schema.member.id, memberId), eq(schema.member.organizationId, orgId)))
    .limit(1)
  return m ?? null
}

async function nameOf(c: Context<AppEnv>, userId: string) {
  const [u] = await c.var.ports.db
    .select({ name: schema.user.name })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1)
  return u?.name ?? null
}

/** Ask KF Auth to send it; logged when it fails, so Whistle hears of it. */
async function send(c: Context<AppEnv>, invite: KfInvite): Promise<KfInviteResult> {
  const kf = c.var.kf
  if (!kf?.invite) return { ok: false, status: 0, error: 'Email is not set up on this deployment' }
  const result = await kf.invite(invite)
  if (!result.ok) console.error('[org-email]', result.status, result.error)
  return result
}

const emailFailure = (r: KfInviteResult) =>
  r.status === 403
    ? 'KF Auth refused to send it (are invitations on for this app?)'
    : r.status === 429
      ? 'Too many emails just now; try again in a minute'
      : (r.error ?? 'The email could not be sent')

export function orgMemberRoutes() {
  const app = new Hono<AppEnv>()

  app.post('/api/accounts/:slug/members', async (c) => {
    const ctx = await managedOrg(c, true)
    if (ctx instanceof Response) return ctx
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>
    const email = typeof body.email === 'string' ? normalizeEmail(body.email) : ''
    if (!looksLikeEmail(email)) return jsonError(c, 422, 'Enter an email address')
    const role = body.role === undefined ? 'member' : body.role
    if (!ROLES.includes(role as (typeof ROLES)[number]))
      return jsonError(c, 422, 'role must be member or admin; invite an owner instead')
    if (role === 'admin' && ctx.role !== 'owner')
      return jsonError(c, 403, 'Only an owner can add an admin')

    const { db } = c.var.ports
    const user = await accountWithAddress(db, c.var.kf, email)
    if (user && (await roleOfUser(db, ctx.org.id, user.id)))
      return c.json({ status: 'already-member', name: user.name })
    if (user?.confirmed) {
      const added = await db
        .insert(schema.member)
        .values({ organizationId: ctx.org.id, userId: user.id, role: role as string })
        .onConflictDoNothing()
        .returning({ id: schema.member.id })
      // Another request added them first.
      if (!added.length) return c.json({ status: 'already-member', name: user.name })
      return c.json({ status: 'added', name: user.name }, 201)
    }
    // No account here known to hold it: they join when they next sign in with this address.
    await db
      .insert(schema.pendingMembers)
      .values({ organizationId: ctx.org.id, email, role: role as string, addedBy: ctx.userId })
      .onConflictDoUpdate({
        target: [schema.pendingMembers.organizationId, schema.pendingMembers.email],
        set: { role: role as string },
      })
    const sent = await send(
      c,
      addedEmail({
        appUrl: c.var.config.appUrl,
        email,
        orgSlug: ctx.org.slug,
        orgName: ctx.org.name,
        adderName: await nameOf(c, ctx.userId),
        role: role as string,
      }),
    )
    return c.json(
      {
        status: 'pending',
        email,
        emailed: sent.ok,
        ...(sent.ok ? {} : { emailError: emailFailure(sent) }),
      },
      202,
    )
  })

  app.get('/api/accounts/:slug/members/pending', async (c) => {
    const ctx = await managedOrg(c, false)
    if (ctx instanceof Response) return ctx
    const rows = await c.var.ports.db
      .select({
        id: schema.pendingMembers.id,
        email: schema.pendingMembers.email,
        role: schema.pendingMembers.role,
        createdAt: schema.pendingMembers.createdAt,
      })
      .from(schema.pendingMembers)
      .where(eq(schema.pendingMembers.organizationId, ctx.org.id))
    return c.json(rows)
  })

  app.delete('/api/accounts/:slug/members/pending/:id', async (c) => {
    const ctx = await managedOrg(c, true)
    if (ctx instanceof Response) return ctx
    const gone = await c.var.ports.db
      .delete(schema.pendingMembers)
      .where(
        and(
          eq(schema.pendingMembers.id, c.req.param('id')),
          eq(schema.pendingMembers.organizationId, ctx.org.id),
        ),
      )
      .returning({ id: schema.pendingMembers.id })
    if (!gone.length) return jsonError(c, 404, 'Not found')
    return c.json({ ok: true })
  })

  app.post('/api/accounts/:slug/invitations/:id/email', async (c) => {
    const ctx = await managedOrg(c, true)
    if (ctx instanceof Response) return ctx
    const [inv] = await c.var.ports.db
      .select()
      .from(schema.invitation)
      .where(
        and(
          eq(schema.invitation.id, c.req.param('id')),
          eq(schema.invitation.organizationId, ctx.org.id),
        ),
      )
      .limit(1)
    if (!inv || inv.status !== 'pending' || inv.expiresAt.getTime() < Date.now())
      return jsonError(c, 404, 'No pending invitation with that id')
    const sent = await send(
      c,
      invitationEmail({
        appUrl: c.var.config.appUrl,
        email: inv.email,
        invitationId: inv.id,
        orgName: ctx.org.name,
        inviterName: await nameOf(c, inv.inviterId ?? ctx.userId),
        role: inv.role ?? 'member',
      }),
    )
    if (!sent.ok) return jsonError(c, 503, emailFailure(sent))
    return c.json({ ok: true, email: inv.email })
  })

  // The roster: everyone in the org with their address, and its pending invitations. Its
  // members see it, as they did with better-auth, and so do KF admins.
  app.get('/api/accounts/:slug/roster', async (c) => {
    const userId = requireUser(c, false)
    if (userId instanceof Response) return userId
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    const member = await memberRole(c, org.id)
    // An owner manages it already: no need to ask KF Auth.
    const manage = member === 'owner' ? null : await manageRole(c, org.id)
    const role = manage?.role ?? member
    if (!member && !manage?.kfAdmin) return jsonError(c, 403, 'Not a member of this organization')
    const { db } = c.var.ports
    const [members, invitations] = await Promise.all([
      db
        .select({
          id: schema.member.id,
          userId: schema.member.userId,
          role: schema.member.role,
          public: schema.member.publicMembership,
          createdAt: schema.member.createdAt,
          name: schema.user.name,
          email: schema.user.email,
          image: schema.user.image,
        })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(eq(schema.member.organizationId, org.id)),
      db
        .select({
          id: schema.invitation.id,
          email: schema.invitation.email,
          role: schema.invitation.role,
          expiresAt: schema.invitation.expiresAt,
          createdAt: schema.invitation.createdAt,
        })
        .from(schema.invitation)
        .where(
          and(
            eq(schema.invitation.organizationId, org.id),
            eq(schema.invitation.status, 'pending'),
          ),
        ),
    ])
    return c.json({
      viewer: { userId, role, member, kfAdmin: !!manage?.kfAdmin },
      members,
      invitations,
    })
  })

  app.patch('/api/accounts/:slug/members/:memberId', async (c) => {
    const ctx = await managedOrg(c, true)
    if (ctx instanceof Response) return ctx
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>
    const role = body.role
    if (!isOrgRole(role)) return jsonError(c, 422, 'role must be owner, admin or member')
    const target = await memberById(c, ctx.org.id, c.req.param('memberId'))
    if (!target) return jsonError(c, 404, 'Member not found')
    if ((target.role === 'owner' || role === 'owner') && ctx.role !== 'owner')
      return jsonError(c, 403, "Only an owner can change an owner's role or make an owner")
    const changed = await c.var.ports.db
      .update(schema.member)
      .set({ role })
      .where(
        and(
          eq(schema.member.id, target.id),
          eq(schema.member.organizationId, ctx.org.id),
          role === 'owner' ? undefined : notLastOwner(ctx.org.id),
          // Still not an owner, for an admin: one may have been made since it was read.
          ctx.role === 'owner' ? undefined : ne(schema.member.role, 'owner'),
        ),
      )
      .returning({ id: schema.member.id })
    if (!changed.length)
      return ctx.role === 'owner'
        ? jsonError(c, 422, LAST_OWNER)
        : jsonError(c, 403, "Only an owner can change an owner's role or make an owner")
    return c.json({ id: target.id, role })
  })

  // Removing someone, or leaving: your own membership is yours to end, whatever your role.
  app.delete('/api/accounts/:slug/members/:memberId', async (c) => {
    const userId = requireUser(c, true)
    if (userId instanceof Response) return userId
    const org = await orgBySlug(c, c.req.param('slug'))
    if (!org) return jsonError(c, 404, 'Organization not found')
    const target = await memberById(c, org.id, c.req.param('memberId'))
    const self = target?.userId === userId
    // An admin removes only non-owners; leaving, or an owner, is checked for the last owner.
    let onlyNonOwners = false
    if (self) {
      // Leaving takes a session or an admin key, as better-auth's leave took a session.
      const scope = c.var.principal!.scope
      if (scope !== 'session' && scope !== 'admin')
        return jsonError(c, 403, 'Leave with a session or an admin key')
    } else {
      const { role } = await manageRole(c, org.id)
      if (!isAdmin(role)) return jsonError(c, 403, 'Must be an owner or admin to remove members')
      if (!target) return jsonError(c, 404, 'Member not found')
      if (target.role === 'owner' && role !== 'owner')
        return jsonError(c, 403, 'Only an owner can remove an owner')
      onlyNonOwners = role !== 'owner'
    }
    const gone = await c.var.ports.db
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.id, target!.id),
          eq(schema.member.organizationId, org.id),
          notLastOwner(org.id),
          // Still not an owner, for an admin: one may have been made since it was read.
          onlyNonOwners ? ne(schema.member.role, 'owner') : undefined,
        ),
      )
      .returning({ id: schema.member.id })
    if (!gone.length)
      return onlyNonOwners
        ? jsonError(c, 403, 'Only an owner can remove an owner')
        : jsonError(c, 422, LAST_OWNER)
    return c.json({ ok: true })
  })

  app.post('/api/accounts/:slug/invitations', async (c) => {
    const ctx = await managedOrg(c, true)
    if (ctx instanceof Response) return ctx
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>
    const email = typeof body.email === 'string' ? normalizeEmail(body.email) : ''
    if (!looksLikeEmail(email)) return jsonError(c, 422, 'Enter an email address')
    const role = body.role === undefined ? 'member' : body.role
    if (!isOrgRole(role)) return jsonError(c, 422, 'role must be owner, admin or member')
    if (role === 'owner' && ctx.role !== 'owner')
      return jsonError(c, 403, 'Only an owner can invite an owner')
    const { db } = c.var.ports
    const user = await accountWithAddress(db, c.var.kf, email)
    if (user && (await roleOfUser(db, ctx.org.id, user.id)))
      return jsonError(c, 409, 'They are already a member')
    const pending = await db
      .select({ email: schema.invitation.email, expiresAt: schema.invitation.expiresAt })
      .from(schema.invitation)
      .where(
        and(
          eq(schema.invitation.organizationId, ctx.org.id),
          eq(schema.invitation.status, 'pending'),
        ),
      )
    const now = Date.now()
    if (pending.some((i) => i.email.toLowerCase() === email && i.expiresAt.getTime() > now))
      return jsonError(c, 409, 'They already have a pending invitation: email it again instead')
    if (pending.length >= MAX_PENDING_INVITATIONS)
      return jsonError(c, 422, 'Too many pending invitations: cancel some first')
    const [inv] = await db
      .insert(schema.invitation)
      .values({
        organizationId: ctx.org.id,
        email,
        role,
        status: 'pending',
        expiresAt: new Date(now + INVITATION_TTL_MS),
        inviterId: ctx.userId,
      })
      .returning()
    return c.json(
      { id: inv!.id, email: inv!.email, role: inv!.role, expiresAt: inv!.expiresAt },
      201,
    )
  })

  app.delete('/api/accounts/:slug/invitations/:id', async (c) => {
    const ctx = await managedOrg(c, true)
    if (ctx instanceof Response) return ctx
    const canceled = await c.var.ports.db
      .update(schema.invitation)
      .set({ status: 'canceled' })
      .where(
        and(
          eq(schema.invitation.id, c.req.param('id')),
          eq(schema.invitation.organizationId, ctx.org.id),
          eq(schema.invitation.status, 'pending'),
        ),
      )
      .returning({ id: schema.invitation.id })
    if (!canceled.length) return jsonError(c, 404, 'No pending invitation with that id')
    return c.json({ ok: true })
  })

  return app
}
