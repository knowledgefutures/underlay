import { useLoaderData } from 'react-router'

import SettingsLayout, { accountCrumb, userSettingsRail } from '~/components/SettingsLayout'
import type { UseView } from '~/components/uses'
import UsesSettingsList from '~/components/UsesSettingsList'

export default function MyUses() {
  const { uses } = useLoaderData() as { uses: UseView[] }
  return (
    <SettingsLayout
      crumb={accountCrumb}
      title="My uses"
      description="What you declared as built using Underlay collections, including those you made for an organization."
      groups={userSettingsRail}
    >
      <UsesSettingsList uses={uses} newTo="/uses/new" showFor />
    </SettingsLayout>
  )
}
