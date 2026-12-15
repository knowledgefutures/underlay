import { useEffect } from 'react'
import { Link, useLoaderData, useParams } from 'react-router'

import SettingsLayout, { MembersOnly, orgSettingsRail } from '~/components/SettingsLayout'
import type { UseView } from '~/components/uses'
import UsesSettingsList from '~/components/UsesSettingsList'
import { useAppContext } from '~/lib/app-context'
import { canManage, useOrgRole } from '~/lib/org-role'

/** Uses made for the org: its internal tools, sites, and scripts. Owners and admins. */
export default function OurUses() {
  const { owner } = useParams()
  const { currentUser } = useAppContext()
  const { uses } = useLoaderData() as { uses: UseView[] }

  const { member, kfAdmin } = useOrgRole(owner)
  const isAdmin = canManage(member)

  // Neither a member nor a KF admin: send them to the public page.
  const notMember = !!currentUser && !member && !kfAdmin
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
      title="Our uses"
      description="The organization's own uses. They act as the organization, and its owners and admins edit each one."
      groups={orgSettingsRail(owner!)}
    >
      {kfAdmin && !member ? (
        <MembersOnly owner={owner!} what="see its uses" />
      ) : isAdmin ? (
        <UsesSettingsList uses={uses} newTo={`/uses/new?for=${owner}`} showFor={false} />
      ) : (
        <p className="text-ink-muted text-sm">Only organization owners and admins can see this.</p>
      )}
    </SettingsLayout>
  )
}
