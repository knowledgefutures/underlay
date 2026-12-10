import { Link, useLoaderData } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import { EmptyState } from '~/components/ui'
import { PrivatePill, UseCard, type UseView } from '~/components/uses'
import { formatCount, formatDate } from '~/lib/format'
import type { StarredCollection } from '~/routes/starred.data'

/** What you starred: collections and uses, newest star first. Only you see this list. */
export default function StarredPage() {
  const { collections, uses } = useLoaderData() as {
    collections: StarredCollection[]
    uses: UseView[]
  }
  return (
    <BaseLayout>
      <div className="mx-auto max-w-5xl px-4 py-8">
        <h1 className="mb-1 text-xl font-semibold tracking-tight">Starred</h1>
        <p className="text-ink-muted mb-8 text-sm">Only you see what you starred.</p>

        <section className="mb-10">
          <h2 className="text-ink-muted mb-3 text-xs font-semibold tracking-wide uppercase">
            Collections
          </h2>
          {collections.length === 0 ? (
            <EmptyState>Star a collection from its page to keep it here.</EmptyState>
          ) : (
            <ul className="border-rule border-t">
              {collections.map((c) => (
                <li
                  key={`${c.owner}/${c.slug}`}
                  className="border-rule grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5 border-b px-1 py-3"
                >
                  <div className="min-w-0">
                    <p className="text-ink-muted truncate font-mono text-[11.5px]">
                      {c.owner}/{c.slug}
                    </p>
                    <div className="flex items-baseline gap-2">
                      <Link
                        to={`/${c.owner}/${c.slug}`}
                        className="truncate font-semibold hover:underline"
                      >
                        {c.name}
                      </Link>
                      {!c.public && <PrivatePill />}
                    </div>
                    {c.description && (
                      <p className="text-ink-light mt-0.5 line-clamp-1 text-[13px]">
                        {c.description}
                      </p>
                    )}
                  </div>
                  <p className="text-ink-muted text-right text-xs whitespace-nowrap tabular-nums">
                    {c.recordCount === null
                      ? 'No versions yet'
                      : `${formatCount(c.recordCount)} ${c.recordCount === 1 ? 'record' : 'records'}`}
                    {c.lastPushAt && ` · ${formatDate(c.lastPushAt)}`}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h2 className="text-ink-muted mb-3 text-xs font-semibold tracking-wide uppercase">
            Built using collections
          </h2>
          {uses.length === 0 ? (
            <EmptyState>Star a use from its page to keep it here.</EmptyState>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {uses.map((u) => (
                <UseCard key={u.id} use={u} />
              ))}
            </div>
          )}
        </section>
      </div>
    </BaseLayout>
  )
}
