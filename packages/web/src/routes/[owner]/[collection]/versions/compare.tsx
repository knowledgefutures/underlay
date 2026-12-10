import { useEffect, useState } from 'react'
import { useLoaderData, useParams, useSearchParams } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import { CollectionNav } from '~/components/collection-nav'
import { Alert, Button } from '~/components/ui'
import { useShareToken, withToken } from '~/lib/share-token'
import { useIsOwner } from '~/lib/use-is-owner'

function groupByType(records: any[]) {
  const groups: Record<string, any[]> = {}
  for (const r of records) {
    if (!groups[r.type]) groups[r.type] = []
    groups[r.type]!.push(r)
  }
  return groups
}

export default function CollectionDiffPage() {
  const { owner, collection } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const { data, versions } = useLoaderData() as { data: any; versions: any[] }

  const isOwner = useIsOwner(owner)
  const shareToken = useShareToken()

  const [diff, setDiff] = useState<any>(null)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)

  const latestSemver = versions.length > 0 ? versions[0].semver : ''
  const initialTo = searchParams.get('to') || latestSemver
  // Default the base to the version just before `to` — an adjacent-pair diff —
  // rather than the empty set, which reports every record as added.
  const initialToIndex = versions.findIndex((v: any) => v.semver === initialTo)
  const defaultFrom = initialToIndex >= 0 ? (versions[initialToIndex + 1]?.semver ?? '') : ''
  const [fromVer, setFromVer] = useState<string>(searchParams.get('from') ?? defaultFrom)
  const [toVer, setToVer] = useState<string>(initialTo)

  useEffect(() => {
    if (!toVer) return
    setDiffLoading(true)
    setDiff(null)
    setDiffError(null)

    // Abort when the pair changes so an earlier, slower diff can't replace it.
    const controller = new AbortController()
    const fromParam = fromVer ? `?from=${fromVer}` : ''
    fetch(
      withToken(
        `/api/collections/${owner}/${collection}/versions/${toVer}/diff${fromParam}`,
        shareToken,
      ),
      { credentials: 'include', signal: controller.signal },
    )
      .then(async (r) => {
        if (r.ok) {
          const body = await r.json()
          if (!controller.signal.aborted) setDiff(body)
        } else {
          const body = await r.json().catch(() => ({}))
          if (!controller.signal.aborted) setDiffError(body.error ?? 'Failed to load diff')
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setDiffError('Failed to load diff')
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiffLoading(false)
      })
    return () => controller.abort()
  }, [fromVer, toVer, owner, collection, shareToken])

  function handleCompare(e: React.FormEvent) {
    e.preventDefault()
    const form = e.target as HTMLFormElement
    const fd = new FormData(form)
    const f = fd.get('from') as string
    const t = fd.get('to') as string
    setFromVer(f)
    setToVer(t)
    const params: Record<string, string> = { to: t }
    if (f) params.from = f
    if (shareToken) params.token = shareToken
    setSearchParams(params)
  }

  const addedByType = diff ? groupByType(diff.added) : {}
  const updatedByType = diff ? groupByType(diff.updated) : {}
  const removedCount = diff?.removed?.length ?? 0

  const totalAdded = diff?.added?.length ?? 0
  const totalUpdated = diff?.updated?.length ?? 0
  const totalRemoved = removedCount
  const totalChanges = totalAdded + totalUpdated + totalRemoved

  const meta = diff?.meta ?? {}
  const hasMetaChanges =
    meta.schemaChanged || meta.readmeChanged || meta.assetsAdded > 0 || meta.assetsRemoved > 0

  return (
    <BaseLayout>
      <div className="mx-auto max-w-5xl px-4 py-8">
        <CollectionNav
          owner={owner!}
          collection={collection!}
          isPublic={data.public}
          usedBy={data.usedBy}
          starred={data.starred}
          isOwner={!!isOwner}
          active="versions"
          version={latestSemver || undefined}
          isLatest
        />

        {/* Version selector */}
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-ink-muted text-sm font-semibold tracking-wide uppercase">
            Compare versions
          </h2>
          <form onSubmit={handleCompare} className="flex items-center gap-2 text-sm">
            <select
              name="from"
              defaultValue={fromVer}
              className="border-rule bg-parchment focus:border-ink rounded-control cursor-pointer border px-2 py-1 font-mono text-xs focus:outline-none"
            >
              <option value="">Previous version</option>
              {versions.map((v: any) => (
                <option key={v.semver} value={v.semver}>
                  {v.semver}
                </option>
              ))}
            </select>
            <span className="text-ink-muted">→</span>
            <select
              name="to"
              defaultValue={toVer}
              className="border-rule bg-parchment focus:border-ink rounded-control cursor-pointer border px-2 py-1 font-mono text-xs focus:outline-none"
            >
              {versions.map((v: any) => (
                <option key={v.semver} value={v.semver}>
                  {v.semver}
                </option>
              ))}
            </select>
            <Button type="submit" size="sm">
              Compare
            </Button>
          </form>
        </div>

        {diffError && (
          <Alert variant="error" className="mb-6">
            {diffError}
          </Alert>
        )}

        {diffLoading && <p className="text-ink-muted py-8 text-center text-sm">Loading diff…</p>}

        {diff && (
          <div>
            {/* Summary bar */}
            <div className="border-rule bg-parchment-dark rounded-surface mb-6 flex flex-wrap items-center gap-x-4 gap-y-1 border px-4 py-2.5 text-sm">
              <span className="text-ink-muted">
                {/* The API names the base: without ?from= it's the version before, or none. */}
                {diff.from ?? '∅'} → {diff.to}
              </span>
              <span className="text-ink-muted">·</span>
              <span>
                <strong className="text-ink">{totalChanges.toLocaleString('en-US')}</strong> changes
              </span>
              {totalAdded > 0 && (
                <span className="text-green-700">+{totalAdded.toLocaleString('en-US')} added</span>
              )}
              {totalUpdated > 0 && (
                <span className="text-amber-700">
                  ~{totalUpdated.toLocaleString('en-US')} updated
                </span>
              )}
              {totalRemoved > 0 && (
                <span className="text-red-700">
                  -{totalRemoved.toLocaleString('en-US')} removed
                </span>
              )}
              {meta.schemaChanged && <span className="text-purple-700">schema</span>}
              {meta.readmeChanged && <span className="text-blue-700">readme</span>}
              {meta.assetsAdded > 0 && (
                <span className="text-green-700">+{meta.assetsAdded} assets</span>
              )}
              {meta.assetsRemoved > 0 && (
                <span className="text-red-700">-{meta.assetsRemoved} assets</span>
              )}
            </div>

            {/* Metadata changes */}
            {hasMetaChanges && (
              <div className="mb-8">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
                  <span className="h-2 w-2 rounded-full bg-blue-600"></span>
                  Metadata changes
                </h3>
                <div className="border-rule rounded-surface overflow-x-auto border">
                  <table className="w-full text-sm">
                    <tbody>
                      {meta.schemaChanged && (
                        <tr className="border-rule border-b">
                          <td className="text-ink-muted w-32 p-3 font-medium">Schema</td>
                          <td className="p-3 text-purple-700">Modified</td>
                        </tr>
                      )}
                      {meta.readmeChanged && (
                        <tr className="border-rule border-b">
                          <td className="text-ink-muted w-32 p-3 font-medium">README</td>
                          <td className="p-3">
                            {!meta.readmeFrom && meta.readmeTo ? (
                              <span className="text-green-700">Added</span>
                            ) : meta.readmeFrom && !meta.readmeTo ? (
                              <span className="text-red-700">Removed</span>
                            ) : (
                              <span className="text-blue-700">Modified</span>
                            )}
                          </td>
                        </tr>
                      )}
                      {meta.assetsAdded > 0 && (
                        <tr className="border-rule border-b">
                          <td className="text-ink-muted w-32 p-3 font-medium">Assets added</td>
                          <td className="p-3 text-green-700">+{meta.assetsAdded}</td>
                        </tr>
                      )}
                      {meta.assetsRemoved > 0 && (
                        <tr className="border-rule border-b last:border-b-0">
                          <td className="text-ink-muted w-32 p-3 font-medium">Assets removed</td>
                          <td className="p-3 text-red-700">-{meta.assetsRemoved}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {totalChanges === 0 && !hasMetaChanges && (
              <p className="text-ink-muted py-8 text-center text-sm">
                No changes between these versions.
              </p>
            )}

            {/* Added records */}
            {totalAdded > 0 && (
              <div className="mb-8">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
                  <span className="h-2 w-2 rounded-full bg-green-600"></span>
                  Added ({totalAdded.toLocaleString('en-US')})
                </h3>
                {Object.entries(addedByType).map(([type, records]: [string, any[]]) => (
                  <div key={type} className="mb-4">
                    <div className="text-ink-muted mb-1.5 text-xs font-medium">
                      {type} ({records.length})
                    </div>
                    <div className="border-rule rounded-surface overflow-x-auto border">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="border-rule border-b bg-green-50">
                            <th className="w-48 p-2 text-left font-medium">ID</th>
                            <th className="p-2 text-left font-medium">Data</th>
                          </tr>
                        </thead>
                        <tbody>
                          {records.slice(0, 50).map((r: any) => (
                            <tr key={r.id} className="border-rule border-t hover:bg-green-50/50">
                              <td className="text-ink-muted p-2 align-top font-mono text-[11px]">
                                {r.id.length > 30 ? r.id.slice(0, 30) + '…' : r.id}
                              </td>
                              <td className="p-2">
                                <pre className="max-h-24 overflow-y-auto font-mono text-[11px] break-all whitespace-pre-wrap">
                                  {JSON.stringify(r.data, null, 2)}
                                </pre>
                              </td>
                            </tr>
                          ))}
                          {records.length > 50 && (
                            <tr className="border-rule border-t">
                              <td colSpan={2} className="text-ink-muted p-2 text-center">
                                … and {records.length - 50} more
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Updated records */}
            {totalUpdated > 0 && (
              <div className="mb-8">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
                  <span className="h-2 w-2 rounded-full bg-amber-500"></span>
                  Updated ({totalUpdated.toLocaleString('en-US')})
                </h3>
                {Object.entries(updatedByType).map(([type, records]: [string, any[]]) => (
                  <div key={type} className="mb-4">
                    <div className="text-ink-muted mb-1.5 text-xs font-medium">
                      {type} ({records.length})
                    </div>
                    <div className="border-rule rounded-surface overflow-x-auto border">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="border-rule border-b bg-amber-50">
                            <th className="w-48 p-2 text-left font-medium">ID</th>
                            <th className="p-2 text-left font-medium">New data</th>
                          </tr>
                        </thead>
                        <tbody>
                          {records.slice(0, 50).map((r: any) => (
                            <tr key={r.id} className="border-rule border-t hover:bg-amber-50/50">
                              <td className="text-ink-muted p-2 align-top font-mono text-[11px]">
                                {r.id.length > 30 ? r.id.slice(0, 30) + '…' : r.id}
                              </td>
                              <td className="p-2">
                                <pre className="max-h-24 overflow-y-auto font-mono text-[11px] break-all whitespace-pre-wrap">
                                  {JSON.stringify(r.data, null, 2)}
                                </pre>
                              </td>
                            </tr>
                          ))}
                          {records.length > 50 && (
                            <tr className="border-rule border-t">
                              <td colSpan={2} className="text-ink-muted p-2 text-center">
                                … and {records.length - 50} more
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Removed records */}
            {totalRemoved > 0 && (
              <div className="mb-8">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
                  <span className="h-2 w-2 rounded-full bg-red-600"></span>
                  Removed ({totalRemoved.toLocaleString('en-US')})
                </h3>
                <div className="border-rule rounded-surface overflow-x-auto border">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-rule border-b bg-red-50">
                        <th className="w-48 p-2 text-left font-medium">Type</th>
                        <th className="p-2 text-left font-medium">Record ID</th>
                      </tr>
                    </thead>
                    <tbody>
                      {diff.removed.slice(0, 100).map((r: { id: string; type: string }) => (
                        <tr
                          key={`${r.type}/${r.id}`}
                          className="border-rule border-t hover:bg-red-50/50"
                        >
                          <td className="text-ink-muted p-2 text-[11px]">{r.type}</td>
                          <td className="text-ink-muted p-2 font-mono text-[11px]">{r.id}</td>
                        </tr>
                      ))}
                      {diff.removed.length > 100 && (
                        <tr className="border-rule border-t">
                          <td colSpan={2} className="text-ink-muted p-2 text-center">
                            … and {diff.removed.length - 100} more
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {!diff && !diffError && !diffLoading && (
          <p className="text-ink-muted py-8 text-center text-sm">Select versions to compare.</p>
        )}
      </div>
    </BaseLayout>
  )
}
