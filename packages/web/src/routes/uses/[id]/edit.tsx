import { Link, useLoaderData } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import UseForm, { type PickedCollection } from '~/components/UseForm'
import type { UseView } from '~/components/uses'

export default function EditUsePage() {
  const { use } = useLoaderData() as { use: UseView }
  // A collection the editor can't read can't be kept: the API takes only readable ones.
  const collections: PickedCollection[] = use.collections
    .filter((c) => c.slug)
    .map((c) => ({
      key: `${c.owner}/${c.slug}`,
      name: c.name,
      public: c.public,
      major: c.major ?? false,
      minor: c.minor ?? false,
      patch: c.patch ?? false,
    }))
  return (
    <BaseLayout>
      <div className="mx-auto max-w-2xl px-4 py-8">
        <p className="mb-4 text-sm">
          <Link to={`/uses/${use.id}`} className="text-link hover:underline">
            {use.name}
          </Link>{' '}
          <span className="text-ink-muted">/ edit</span>
        </p>
        <h1 className="mb-6 text-xl font-semibold tracking-tight">Edit use</h1>
        <UseForm use={use} initialCollections={collections} />
      </div>
    </BaseLayout>
  )
}
