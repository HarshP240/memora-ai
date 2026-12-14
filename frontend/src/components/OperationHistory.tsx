import { opSummary } from '@/components/HeapViews'
import { Badge, Card, CardHeader, EmptyState } from '@/components/ui/primitives'
import type { OperationItem } from '@/services/api'

export function OperationHistory({ ops, limit = 12, title = 'Operation history' }: { ops: OperationItem[]; limit?: number; title?: string }) {
  const rows = ops.slice(0, limit)
  return (
    <Card>
      <CardHeader title={title} action={<span className="num text-xs text-muted">newest first</span>} />
      {rows.length === 0 ? <EmptyState title="No operations yet" /> : (
        <table className="num w-full text-xs" data-testid="history">
          <thead className="text-left text-muted"><tr><th className="px-3 py-1.5 font-medium">#</th><th className="font-medium">Operation</th><th className="font-medium">Result</th><th className="px-3 text-right font-medium" title="Time around the ctypes call in the worker, includes call overhead">call</th></tr></thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.seq} className="border-t border-border">
                <td className="px-3 py-1.5 text-muted">{o.seq}</td>
                <td>{opSummary(o)}</td>
                <td>{o.result_status === 'ok' ? <Badge tone="ok">ok{o.result_id ? ` → #${o.result_id}` : ''}</Badge> : <Badge tone="bad">{o.result_status}</Badge>}</td>
                <td className="px-3 text-right text-muted">{o.call_ns != null ? `${(o.call_ns / 1000).toFixed(1)} µs` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  )
}
