/** Email addresses, matched to accounts here as KF Auth has them. */
import { and, eq, sql } from 'drizzle-orm'

import type { Kf } from '../auth/kf.js'
import { isUniqueViolation } from '../db/errors.js'
import * as schema from '../db/schema.js'
import type { Db } from '../ports.js'

export const normalizeEmail = (email: string) => email.trim().toLowerCase()

/** The part of the KF client that answers for addresses. */
type Addresses = Pick<Kf, 'address'> | null | undefined

/** The account here with this address on its row, if any, and the KF id it signs in with. */
async function rowWith(db: Db, email: string) {
  const [u] = await db
    .select({ id: schema.user.id, name: schema.user.name, kfId: schema.account.accountId })
    .from(schema.user)
    .leftJoin(
      schema.account,
      and(eq(schema.account.userId, schema.user.id), eq(schema.account.providerId, 'kf-auth')),
    )
    .where(sql`lower(${schema.user.email}) = ${normalizeEmail(email)}`)
    .limit(1)
  return u ?? null
}

/** Bring a user's address up to date with KF Auth's, and say whether it had changed. */
export async function refreshAddress(
  db: Db,
  kf: Addresses,
  userId: string,
): Promise<'current' | 'moved' | 'unknown'> {
  const [row] = await db
    .select({ email: schema.user.email, kfId: schema.account.accountId })
    .from(schema.user)
    .innerJoin(
      schema.account,
      and(eq(schema.account.userId, schema.user.id), eq(schema.account.providerId, 'kf-auth')),
    )
    .where(eq(schema.user.id, userId))
    .limit(1)
  const now = row && (await kf?.address(row.kfId))
  if (!now) return 'unknown'
  const email = normalizeEmail(now.email)
  if (email === normalizeEmail(row.email)) return now.verified ? 'current' : 'unknown'
  try {
    await db
      .update(schema.user)
      .set({ email, emailVerified: now.verified, updatedAt: new Date() })
      .where(and(eq(schema.user.id, userId), eq(schema.user.email, row.email)))
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
  }
  return 'moved'
}

/** The account here that holds an address, `confirmed` when KF Auth has verified it as theirs. */
export async function accountWithAddress(
  db: Db,
  kf: Addresses,
  email: string,
): Promise<{ id: string; name: string; confirmed: boolean } | null> {
  const user = await rowWith(db, email)
  if (!user) return null
  const state = await refreshAddress(db, kf, user.id)
  if (state === 'moved') return null
  return { id: user.id, name: user.name, confirmed: state === 'current' }
}

/** Bring another account here with this address up to date, before KF user `kfId` signs in with it. */
export async function freeAddress(db: Db, kf: Addresses, email: string, kfId: string) {
  const user = await rowWith(db, email)
  if (user?.kfId && user.kfId !== kfId) await refreshAddress(db, kf, user.id)
}
