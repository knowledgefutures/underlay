import { useLoaderData, useParams } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import { CollectionNav } from '~/components/collection-nav'
import { RecordsView, VersionInfoBar } from '~/components/version-views'
import type { RecordsPage } from '~/lib/records-page'
import { useIsOwner } from '~/lib/use-is-owner'

export default function VersionRecordsPage() {
  const { owner, collection, n } = useParams()
  const { version, collectionData, records } = useLoaderData() as {
    version: any
    collectionData: any
    records: RecordsPage
  }
  const isOwner = useIsOwner(owner)

  return (
    <BaseLayout>
      <div className="mx-auto max-w-5xl px-4 py-8">
        <CollectionNav
          owner={owner!}
          collection={collection!}
          isPublic={collectionData?.public}
          usedBy={collectionData?.usedBy}
          starred={collectionData?.starred}
          isOwner={!!isOwner}
          active="records"
          version={version.semver}
          isLatest={collectionData?.latestVersion?.semver === version.semver}
        />
        <VersionInfoBar
          version={version}
          typeCount={Object.keys(version.typeCounts ?? {}).length}
        />
        <RecordsView
          owner={owner!}
          collection={collection!}
          version={version}
          basePath={`/${owner}/${collection}/v/${n}/records`}
          page={records}
        />
      </div>
    </BaseLayout>
  )
}
