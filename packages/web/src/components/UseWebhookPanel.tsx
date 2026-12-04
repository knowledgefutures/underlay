/**
 * A use's webhook, on its page, for those who manage it: where it goes, whether it's on,
 * the latest deliveries (each retryable), a test ping, and a new secret, shown once.
 */
import { useCallback, useEffect, useState } from 'react'

import { CopyButton } from '~/components/copy-button'
import { Alert, Button, Table, Td, Th } from '~/components/ui'
import type { UseWebhook } from '~/components/uses'
import { formatDateTime } from '~/lib/format'

interface Delivery {
  id: string
  event: string
  collection: string | null
  semver: string | null
  bumpType: string | null
  status: 'pending' | 'success' | 'failed'
  attempts: number
  responseCode: number | null
  error: string | null
  createdAt: string
}

const STATUS = {
  pending: 'text-ink-muted',
  success: 'text-green-800',
  failed: 'text-red-700',
}

export default function UseWebhookPanel({
  useId,
  webhook,
}: {
  useId: string
  webhook: UseWebhook
}) {
  const [deliveries, setDeliveries] = useState<Delivery[] | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(() => {
    fetch(`/api/uses/${useId}/deliveries?limit=20`, { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : { deliveries: [] }))
      .then((b) => setDeliveries(b.deliveries ?? []))
      .catch(() => setDeliveries([]))
  }, [useId])
  useEffect(load, [load])

  async function post(path: string) {
    setMessage(null)
    const res = await fetch(`/api/uses/${useId}/${path}`, {
      method: 'POST',
      credentials: 'include',
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) setMessage({ ok: false, text: body.error ?? 'Something went wrong' })
    return res.ok ? body : null
  }

  return (
    <section className="border-rule mt-8 border-t pt-6">
      <h2 className="text-ink-muted mb-3 text-xs font-semibold tracking-wide uppercase">Webhook</h2>
      <p className="font-mono text-sm break-all">{webhook.url}</p>
      <p className="text-ink-muted mt-1 text-xs">
        {webhook.enabled ? 'On' : 'Off'}
        {webhook.lastDeliveryAt && ` · last delivered ${formatDateTime(webhook.lastDeliveryAt)}`}
        {webhook.lastStatus === 'failed' && (
          <span className="text-red-700"> · the latest delivery failed</span>
        )}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={async () => {
            if (await post('webhook/test')) {
              setMessage({ ok: true, text: 'Test sent.' })
              setTimeout(load, 1500)
            }
          }}
        >
          Send a test
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={async () => {
            const b = await post('webhook/secret')
            if (b?.webhookSecret) setSecret(b.webhookSecret)
          }}
        >
          New secret
        </Button>
      </div>
      {message && (
        <Alert variant={message.ok ? 'success' : 'error'} className="mt-3">
          {message.text}
        </Alert>
      )}
      {secret && (
        <div className="mt-3">
          <div className="bg-parchment-dark/60 border-rule rounded-control flex items-center gap-2 border px-2.5 py-1.5">
            <code className="min-w-0 flex-1 font-mono text-xs break-all">{secret}</code>
            <CopyButton text={secret} label="Copy" />
          </div>
          <p className="text-ink-muted mt-1 text-xs">
            Shown this once. Deliveries are signed with it from now on; the old one no longer works.
          </p>
        </div>
      )}

      <h3 className="mt-6 mb-2 text-sm font-medium">Recent deliveries</h3>
      {deliveries === null ? (
        <p className="text-ink-muted text-sm">Loading…</p>
      ) : deliveries.length === 0 ? (
        <p className="text-ink-muted text-sm">None yet.</p>
      ) : (
        <Table dense>
          <thead>
            <tr>
              <Th>When</Th>
              <Th>What</Th>
              <Th>Result</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {deliveries.map((d) => (
              <tr key={d.id}>
                <Td className="whitespace-nowrap">{formatDateTime(d.createdAt)}</Td>
                <Td>
                  {d.event === 'ping' ? (
                    'Test'
                  ) : (
                    <>
                      <span className="font-mono">{d.collection}</span> {d.semver}
                      {d.bumpType && <span className="text-ink-muted"> ({d.bumpType})</span>}
                    </>
                  )}
                </Td>
                <Td className={STATUS[d.status]}>
                  {d.status}
                  {d.responseCode ? ` · ${d.responseCode}` : ''}
                  {d.status === 'failed' && d.error && !d.responseCode ? ` · ${d.error}` : ''}
                  {d.attempts > 1 ? ` · ${d.attempts} tries` : ''}
                </Td>
                <Td className="text-right">
                  {d.status === 'failed' && (
                    <Button
                      size="sm"
                      variant="link"
                      onClick={async () => {
                        if (await post(`deliveries/${d.id}/retry`)) setTimeout(load, 1500)
                      }}
                    >
                      Retry
                    </Button>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  )
}
