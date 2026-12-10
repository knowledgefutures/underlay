import { useState } from 'react'
import { Link, useLoaderData, useNavigate } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import { Alert, Button } from '~/components/ui'
import UseForm, { type PickedCollection } from '~/components/UseForm'
import type { UseView } from '~/components/uses'

export default function EditUsePage() {
  const { use } = useLoaderData() as { use: UseView }
  const navigate = useNavigate()
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function remove() {
    setError(null)
    setDeleting(true)
    const res = await fetch(`/api/uses/${use.id}`, { method: 'DELETE', credentials: 'include' })
    if (!res.ok) {
      const b = await res.json().catch(() => ({}))
      setError(b.error ?? 'Could not delete it')
      setDeleting(false)
      return
    }
    void navigate(use.org ? `/${use.org.slug}/settings/uses` : '/settings/uses')
  }
  // Collections its owner can no longer read (access lost, or moved) aren't sent: saving drops them.
  const unseen = use.collections.filter((c) => !c.slug).length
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
        <UseForm use={use} initialCollections={collections} unseen={unseen} />

        <section className="mt-12">
          <div className="rounded-surface border border-red-200 p-4">
            <h2 className="mb-2 text-sm font-semibold text-red-700">Danger zone</h2>
            <p className="text-ink-muted mb-3 text-sm">
              Deleting it takes it off every Used by list, stops its webhook, and deletes its
              images. This can't be undone.
            </p>
            {error && (
              <Alert variant="error" className="mb-3">
                {error}
              </Alert>
            )}
            <details>
              <summary className="cursor-pointer text-sm text-red-700 hover:underline">
                Delete this use…
              </summary>
              <div className="mt-3">
                <Button variant="danger" disabled={deleting} onClick={() => void remove()}>
                  {deleting ? 'Deleting…' : `Delete ${use.name}`}
                </Button>
              </div>
            </details>
          </div>
        </section>
      </div>
    </BaseLayout>
  )
}
