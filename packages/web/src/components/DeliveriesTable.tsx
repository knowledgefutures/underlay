/**
 * A webhook's delivery log, as a collection's webhooks and a use's show it: when, what was
 * sent, the result, and Retry for those that didn't succeed.
 */
import { Button, Table, Td, Th } from '~/components/ui'
import { formatDateTime } from '~/lib/format'

export interface Delivery {
  id: string
  event: string
  /** A use's deliveries: owner/slug, or null for one the viewer can't read (`private`). */
  collection?: string | null
  private?: boolean
  semver: string | null
  bumpType: string | null
  status: 'pending' | 'success' | 'failed'
  attempts: number
  responseCode: number | null
  error: string | null
  createdAt: string
}

const STATUS_STYLES: Record<Delivery['status'], string> = {
  success: 'text-green-700',
  failed: 'text-red-700',
  pending: 'text-ink-muted',
}

function What({ d }: { d: Delivery }) {
  if (d.event === 'ping') return <>Test</>
  if (d.private) return <span className="text-ink-muted">A private collection</span>
  return (
    <>
      {d.collection ? <span className="font-mono">{d.collection}</span> : d.event}
      {d.semver && <span className="text-ink-muted"> · {d.semver}</span>}
      {d.bumpType && <span className="text-ink-muted"> ({d.bumpType})</span>}
    </>
  )
}

export function DeliveriesTable({
  deliveries,
  onRetry,
}: {
  deliveries: Delivery[]
  onRetry: (id: string) => void
}) {
  return (
    <Table dense>
      <thead>
        <tr>
          <Th>When</Th>
          <Th>What</Th>
          <Th>Status</Th>
          <Th>Code</Th>
          <Th>Attempts</Th>
          <Th />
        </tr>
      </thead>
      <tbody>
        {deliveries.map((d) => (
          <tr key={d.id} className="align-top">
            <Td className="text-ink-muted whitespace-nowrap">{formatDateTime(d.createdAt)}</Td>
            <Td>
              <What d={d} />
            </Td>
            <Td className={`font-medium ${STATUS_STYLES[d.status]}`}>
              {d.status}
              {d.error && d.status === 'failed' && (
                <span className="text-ink-muted block font-normal">{d.error}</span>
              )}
            </Td>
            <Td>{d.responseCode ?? '—'}</Td>
            <Td>{d.attempts}</Td>
            <Td>
              {d.status !== 'success' && (
                <Button variant="link" size="sm" onClick={() => onRetry(d.id)}>
                  Retry
                </Button>
              )}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}
