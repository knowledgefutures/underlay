import { Link, useLoaderData, useParams } from 'react-router'

import ApiKeysPanel from '~/components/ApiKeysPanel'
import SettingsLayout, { MembersOnly, orgSettingsRail } from '~/components/SettingsLayout'
import { useAppContext } from '~/lib/app-context'
import { canManage, useOrgRole } from '~/lib/org-role'

export default function OwnerSettingsKeys() {
  const { owner } = useParams()
  const { currentUser } = useAppContext()
  const { collections } = useLoaderData() as { collections: any[] }

  const org = currentUser?.orgs?.find((o: any) => o.slug === owner)
  const { member, kfAdmin } = useOrgRole(owner)
  const isAdmin = canManage(member)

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
      title="API keys"
      description="Keys for pushing and pulling this organization's collections. A key made here works only in this organization. Keys belong to you, not the organization."
      groups={orgSettingsRail(owner!)}
    >
      {kfAdmin && !member ? (
        <MembersOnly owner={owner!} what="make keys for it" />
      ) : (
        <ApiKeysPanel
          owner={owner!}
          collections={collections}
          canManage={isAdmin}
          org={{ id: org?.organizationId ?? '', name: org?.displayName ?? owner! }}
        />
      )}
    </SettingsLayout>
  )
}
