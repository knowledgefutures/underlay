import { useOrgRole } from '~/lib/org-role'

/**
 * Whether the current user is a member of `owner`, the org that owns a collection: what a
 * collection's Settings tab and member views take (server access.ts collectionAccess). A
 * KF admin who isn't a member sees a collection as the public does.
 * One definition so the Settings tab doesn't appear and disappear between collection pages.
 */
export function useIsOwner(owner: string | undefined): boolean {
  return useOrgRole(owner).member !== null
}
