import { useLoaderData } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import UseForm, { type PickedCollection } from '~/components/UseForm'

export default function NewUsePage() {
  const { collections, forOrg, offered } = useLoaderData() as {
    collections: PickedCollection[]
    forOrg: string | null
    offered: NonNullable<React.ComponentProps<typeof UseForm>['offered']> | null
  }
  return (
    <BaseLayout>
      <div className="mx-auto max-w-2xl px-4 py-8">
        <h1 className="mb-1 text-xl font-semibold tracking-tight">Declare new use</h1>
        <p className="text-ink-muted mb-6 text-sm">
          Something built using Underlay collections: a site, a tool, a book or paper, or a script.
          It's listed under Used by on each collection it uses.
        </p>
        <UseForm initialCollections={collections} initialFor={forOrg} offered={offered} />
      </div>
    </BaseLayout>
  )
}
