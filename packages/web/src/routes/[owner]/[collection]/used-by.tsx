import { useLoaderData, useParams } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import { CollectionNav } from '~/components/collection-nav'
import { EmptyState } from '~/components/ui'
import { UsedByList, type UseView } from '~/components/uses'
import { useIsOwner } from '~/lib/use-is-owner'

/** What people built using this collection: sites, tools, books, scripts. */
export default function CollectionUsedByPage() {
  const { owner, collection } = useParams()
  const { data, uses } = useLoaderData() as { data: any; uses: UseView[] }
  const isOwner = useIsOwner(owner)
  const declare = `/uses/new?collection=${encodeURIComponent(`${owner}/${collection}`)}`

  return (
    <BaseLayout>
      <div className="mx-auto max-w-5xl px-4 py-8">
        <CollectionNav
          owner={owner!}
          collection={collection!}
          info={{ ...data, usedBy: uses.length }}
          isOwner={isOwner}
          active="used-by"
          version={data.latestVersion?.semver}
          isLatest
        />
        <UsedByList
          uses={uses}
          heading="Built using this collection"
          org={owner!}
          orgName={data.ownerName ?? owner!}
          members={isOwner}
          action={{ to: declare, label: 'Use this collection' }}
          empty={
            <EmptyState>
              Nothing is listed as built using this collection yet. Building something with it? Use
              this collection to declare it, and it shows here.
            </EmptyState>
          }
        />
      </div>
    </BaseLayout>
  )
}
