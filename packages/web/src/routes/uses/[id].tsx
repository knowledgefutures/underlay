import { useState } from 'react'
import { Link, useLoaderData, useNavigate, useRevalidator } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import StarButton from '~/components/StarButton'
import { Alert, Button, ButtonLink } from '~/components/ui'
import { linkLabel, MadeBy, PrivatePill, UseImage, type UseView } from '~/components/uses'
import UseWebhookPanel from '~/components/UseWebhookPanel'
import { useAppContext } from '~/lib/app-context'
import { formatDate } from '~/lib/format'

const DECLARED_IN = {
  form: 'on underlay.org',
  cli: 'from a script, with the command line',
  meta: "from its site's meta tags",
}

/** A use's page: what it is, who made it, and the collections it uses. */
export default function UsePage() {
  const { use } = useLoaderData() as { use: UseView }
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const revalidator = useRevalidator()
  const { currentUser } = useAppContext()
  const isOrgAdmin = !!currentUser?.orgs?.some(
    (o: { slug: string; role: string }) =>
      o.slug === use.org?.slug && (o.role === 'owner' || o.role === 'admin'),
  )

  async function setHidden(org: string, hide: boolean) {
    setError(null)
    const res = await fetch(`/api/accounts/${org}/hidden-uses/${use.id}`, {
      method: hide ? 'PUT' : 'DELETE',
      credentials: 'include',
    })
    if (!res.ok) {
      const b = await res.json().catch(() => ({}))
      setError(b.error ?? 'Could not change it')
      return
    }
    void revalidator.revalidate()
  }

  async function claim() {
    setError(null)
    const res = await fetch(`/api/uses/${use.id}/claim`, { method: 'POST', credentials: 'include' })
    if (!res.ok) {
      const b = await res.json().catch(() => ({}))
      setError(b.error ?? 'Could not take it over')
      return
    }
    void revalidator.revalidate()
  }

  async function remove() {
    setError(null)
    const res = await fetch(`/api/uses/${use.id}`, { method: 'DELETE', credentials: 'include' })
    if (!res.ok) {
      const b = await res.json().catch(() => ({}))
      setError(b.error ?? 'Could not delete it')
      return
    }
    void navigate(use.org ? `/${use.org.slug}/settings/uses` : '/settings/uses')
  }

  const readable = use.collections.filter((c) => c.slug)
  const hidden = use.collections.length - readable.length

  return (
    <BaseLayout>
      <div className="mx-auto max-w-3xl px-4 py-8">
        <div className="border-rule rounded-surface relative mb-6 aspect-[1.91/1] overflow-hidden border">
          <UseImage use={use} sizes="(min-width: 768px) 736px, 100vw" letter="text-7xl" />
        </div>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2.5">
              <h1 className="text-2xl leading-tight font-bold tracking-tight">{use.name}</h1>
              {!use.public && <PrivatePill />}
            </div>
            {use.link && (
              <a
                href={use.link}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="text-link mt-1 inline-block font-mono text-sm break-all hover:underline"
              >
                {linkLabel(use.link)}
              </a>
            )}
          </div>
          <div className="flex items-center gap-2">
            <StarButton
              path={`/api/uses/${use.id}/star`}
              initial={!!use.starred}
              label="this use"
            />
            {use.canManage && (
              <>
                <ButtonLink to={`/uses/${use.id}/edit`} variant="secondary" size="sm">
                  Edit
                </ButtonLink>
                {confirming ? (
                  <>
                    <Button size="sm" variant="danger" onClick={() => void remove()}>
                      Delete it
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="dangerLink" onClick={() => setConfirming(true)}>
                    Delete
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        {error && (
          <Alert variant="error" className="mt-4">
            {error}
          </Alert>
        )}
        {use.needsClaim && (
          <Alert className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                Its maker is no longer a member of {use.org?.name}. Until an admin takes it over, it
                follows their access: it is listed under, and gets webhooks for, only the
                collections they can still read.
              </span>
              {isOrgAdmin && (
                <Button size="sm" variant="secondary" onClick={() => void claim()}>
                  Take over
                </Button>
              )}
            </div>
          </Alert>
        )}

        {use.hiddenBy && use.hiddenBy.length > 0 && (
          <Alert className="mt-4">
            {use.hiddenBy.map((o) => o.name).join(', ')} hid it from{' '}
            {use.hiddenBy.length === 1 ? 'its page' : 'their pages'}. It still lists their
            collections here, still shows elsewhere, and still gets its webhooks.
          </Alert>
        )}

        {use.description && (
          <p className="text-ink-light mt-4 max-w-[68ch] text-[15px] leading-relaxed">
            {use.description}
          </p>
        )}

        <dl className="border-rule mt-8 grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-3 border-t pt-6 text-sm">
          <dt className="text-ink-muted">Made by</dt>
          <dd>{use.madeBy.name}</dd>
          {use.org && (
            <>
              <dt className="text-ink-muted">For</dt>
              <dd>
                <MadeBy use={use} />
              </dd>
            </>
          )}
          {use.managedBy && (
            <>
              <dt className="text-ink-muted">Managed by</dt>
              <dd>
                {use.managedBy.name}
                {use.takenOverAt && (
                  <span className="text-ink-muted"> since {formatDate(use.takenOverAt)}</span>
                )}
              </dd>
            </>
          )}
          <dt className="text-ink-muted">Uses</dt>
          <dd>
            <ul className="flex flex-col gap-1">
              {readable.map((c) => (
                <li key={`${c.owner}/${c.slug}`}>
                  <Link
                    to={`/${c.owner}/${c.slug}`}
                    className="text-link font-mono hover:underline"
                  >
                    {c.owner}/{c.slug}
                  </Link>
                  {c.name && c.name !== c.slug && <span className="text-ink-muted"> {c.name}</span>}{' '}
                  {!c.public && <PrivatePill />}
                  {use.canManage && (c.major || c.minor || c.patch) && (
                    <span className="text-ink-muted text-xs">
                      {' '}
                      · notify on{' '}
                      {(['major', 'minor', 'patch'] as const).filter((b) => c[b]).join(', ')}
                    </span>
                  )}
                </li>
              ))}
              {hidden > 0 && (
                <li className="text-ink-muted">
                  {hidden === 1 ? 'A private collection' : `${hidden} private collections`}
                </li>
              )}
            </ul>
          </dd>
          <dt className="text-ink-muted">Declared</dt>
          <dd>
            {DECLARED_IN[use.declaredIn]}, {formatDate(use.createdAt)}
          </dd>
        </dl>

        {use.hideableFrom && use.hideableFrom.length > 0 && (
          <section className="border-rule mt-8 border-t pt-6">
            <h2 className="text-ink-muted mb-1 text-xs font-semibold tracking-wide uppercase">
              On your organizations' pages
            </h2>
            <p className="text-ink-muted mb-3 text-xs">
              Hiding takes it off the organization's page and its collections' Used by tabs. Its
              members still see it, marked Hidden. Nothing else changes.
            </p>
            <ul className="flex flex-col gap-2">
              {use.hideableFrom.map((o) => (
                <li key={o.slug} className="flex items-center justify-between gap-3 text-sm">
                  <span>
                    {o.name}
                    {o.hidden && <span className="text-ink-muted"> · hidden</span>}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void setHidden(o.slug, !o.hidden)}
                  >
                    {o.hidden ? `Show on ${o.name}'s page` : `Hide from ${o.name}'s page`}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {use.canManage && use.webhook && <UseWebhookPanel useId={use.id} webhook={use.webhook} />}
      </div>
    </BaseLayout>
  )
}
