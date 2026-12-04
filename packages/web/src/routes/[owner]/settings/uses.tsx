import { useEffect } from 'react'
import { Link, useLoaderData, useParams } from 'react-router'

import SettingsLayout, { orgSettingsRail } from '~/components/SettingsLayout'
import type { UseView } from '~/components/uses'
import UsesSettingsList from '~/components/UsesSettingsList'
import { useAppContext } from '~/lib/app-context'

/** Uses made for the org: its internal tools, sites, and scripts. Owners and admins. */
export default function OurUses() {
  const { owner } = useParams()
  const { currentUser } = useAppContext()
  const { uses } = useLoaderData() as { uses: UseView[] }

  const org = currentUser?.orgs?.find((o: any) => o.slug === owner)
  const isAdmin = org?.role === 'owner' || org?.role === 'admin'

  const notMember = !!currentUser && !org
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
      description="What was declared for the organization. Its admins can edit each one, and take over one whose maker has left."
      groups={orgSettingsRail(owner!)}
    >
      {isAdmin ? (
        <UsesSettingsList uses={uses} newTo={`/uses/new?for=${owner}`} showFor={false} claimable />
      ) : (
        <p className="text-ink-muted text-sm">Only organization owners and admins can see this.</p>
      )}
    </SettingsLayout>
  )
}
