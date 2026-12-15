import { useEffect } from 'react'
import { Link, useLoaderData, useParams } from 'react-router'

import type { OrgCollection } from '~/components/org-page'
import OrgPageSettings from '~/components/org-page-settings'
import SettingsLayout, { orgSettingsRail } from '~/components/SettingsLayout'
import type { UseView } from '~/components/uses'
import { useAppContext } from '~/lib/app-context'
import { canManage, useOrgRole } from '~/lib/org-role'

/** How the organization's public page looks: cover, pinned collections, provenance note. */
export default function OwnerPageSettings() {
  const { owner } = useParams()
  const { currentUser } = useAppContext()
  const { orgData, collections, usedBy } = useLoaderData() as {
    orgData: any
    collections: OrgCollection[]
    usedBy: { uses: UseView[]; pinned: string[] }
  }

  // A KF admin manages it as an owner, all but the pins (lib/org-role.ts).
  const { member, manage } = useOrgRole(owner)
  const isAdmin = canManage(manage)

  // Neither a member nor a KF admin: send them to the public page. In an effect, not
  // during render.
  const notMember = !!currentUser && !member && !manage
  useEffect(() => {
    if (notMember) window.location.href = `/${owner}`
  }, [notMember, owner])
  if (notMember) return null

  return (
    <SettingsLayout
      crumb={
        <nav>
          <Link to={`/${owner}`} className="text-link hover:underline">
            {owner}
          </Link>{' '}
          <span className="text-ink-muted">/</span> <span className="text-ink-muted">settings</span>
        </nav>
      }
      title="Page"
      description="How the organization's public page looks."
      groups={orgSettingsRail(owner!)}
    >
      {isAdmin ? (
        <OrgPageSettings
          owner={owner!}
          org={{ displayName: orgData.displayName ?? owner!, avatarUrl: orgData.avatarUrl ?? null }}
          initial={{
            coverColor: orgData.coverColor ?? null,
            coverImageUrl: orgData.coverImageUrl ?? null,
            coverTint: orgData.coverTint ?? true,
            pinned: orgData.pinned ?? [],
            provenanceNote: orgData.provenanceNote ?? null,
          }}
          collections={collections}
          usedBy={usedBy}
          pins={member !== null}
        />
      ) : (
        <p className="text-ink-muted text-sm">
          Only organization owners and admins can change the page.
        </p>
      )}
    </SettingsLayout>
  )
}
