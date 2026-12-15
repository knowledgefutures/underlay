import { useMemo } from 'react'

import { useAppContext } from '~/lib/app-context'

/**
 * The signed-in viewer in an org, as the server decides it (server api/access.ts): the one
 * place pages read it, so a link never shows for a page that turns them away.
 *
 * - member: their role as a member, or null. It decides what they read and write there:
 *   private collections, uses, keys, storage.
 * - manage: the role they manage the org's settings with (profile, page, members, ARK). A
 *   KF admin manages every org as an owner, without becoming a member.
 * - kfAdmin: managing as a KF admin, not as an owner by membership.
 *
 * The server checks again on every request; this only decides what to show.
 */
export interface OrgRole {
  member: string | null
  manage: string | null
  kfAdmin: boolean
  /** The org's id, for a member (from their memberships). */
  orgId: string | null
}

export const canManage = (role: string | null | undefined) => role === 'owner' || role === 'admin'

export function orgRoleOf(currentUser: any, owner: string | undefined): OrgRole {
  const org = currentUser?.orgs?.find((o: { slug: string }) => o.slug === owner)
  const member: string | null = org?.role ?? null
  const kfAdmin = currentUser?.kfRole === 'admin' && member !== 'owner'
  return {
    member,
    manage: kfAdmin ? 'owner' : member,
    kfAdmin,
    orgId: org?.organizationId ?? null,
  }
}

export function useOrgRole(owner: string | undefined): OrgRole {
  const { currentUser } = useAppContext()
  return useMemo(() => orgRoleOf(currentUser, owner), [currentUser, owner])
}
