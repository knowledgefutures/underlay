/**
 * Adding people to an org by email, without an invitation to accept.
 *
 * Someone whose account here holds the address (lib/addresses.ts) joins at once. Anyone
 * else is remembered in
 * `pending_members` and joins the first time they sign in with that address
 * (auth.ts calls applyPendingMembers when a session starts). Addresses are
 * matched lower case, as invitations are.
 */
import { and, eq, inArray } from 'drizzle-orm'

import type { Kf } from '../auth/kf.js'
import * as schema from '../db/schema.js'
import type { Db } from '../ports.js'
import { normalizeEmail, refreshAddress } from './addresses.js'

/** A plausible address: something@something.tld, no spaces. */
export const looksLikeEmail = (email: string) =>
  email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)

/**
 * Make the user a member of every org that added their address, then forget those
 * adds. An org they already belong to keeps the role they have.
 */
export async function applyPendingMembers(
  db: Db,
  kf: Pick<Kf, 'address'> | null | undefined,
  userId: string,
  email: string,
): Promise<number> {
  const pending = await db
    .select()
    .from(schema.pendingMembers)
    .where(eq(schema.pendingMembers.email, normalizeEmail(email)))
  if (!pending.length) return 0
  if ((await refreshAddress(db, kf, userId)) === 'moved') return 0
  const orgIds = pending.map((p) => p.organizationId)
  const existing = await db
    .select({ organizationId: schema.member.organizationId })
    .from(schema.member)
    .where(and(eq(schema.member.userId, userId), inArray(schema.member.organizationId, orgIds)))
  const have = new Set(existing.map((m) => m.organizationId))
  const joins = pending.filter((p) => !have.has(p.organizationId))
  await db.batch([
    ...joins.map((p) =>
      db
        .insert(schema.member)
        .values({ organizationId: p.organizationId, userId, role: p.role })
        .onConflictDoNothing(),
    ),
    db.delete(schema.pendingMembers).where(
      inArray(
        schema.pendingMembers.id,
        pending.map((p) => p.id),
      ),
    ),
  ] as unknown as Parameters<Db['batch']>[0])
  return joins.length
}
