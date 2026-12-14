import { Trash2 } from 'lucide-react'
import { useState } from 'react'

import { opSummary } from '@/components/HeapViews'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader, EmptyState, Input } from '@/components/ui/primitives'
import type { OperationItem } from '@/services/api'
import { formatBytes, hex, int, pct } from '@/utils/format'
import { type Block, blockEnd } from '@/utils/heap'

function Row({ k, v, mono = true }: { k: string; v: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/60 py-1.5 last:border-0">
      <dt className="text-xs text-muted">{k}</dt>
      <dd className={mono ? 'num text-sm' : 'text-sm'}>{v}</dd>
    </div>
  )
}

export function BlockInspector({ block, headerBytes, ops, busy, onFree, onRealloc }: {
  block: Block | null; headerBytes: number; ops: OperationItem[]; busy?: boolean
  onFree: (id: number) => void; onRealloc: (id: number, size: number) => void
}) {
  const [newSize, setNewSize] = useState('')
  if (!block) {
    return (
      <Card data-testid="inspector">
        <CardHeader title="Block inspector" />
        <EmptyState title="No block selected">Click a block in the heap, grid or table to inspect its offsets, size and history.</EmptyState>
      </Card>
    )
  }
  const alloc = block.status === 'allocated'
  const related = alloc ? ops.filter((o) => o.result_id === block.alloc_id || o.target_id === block.alloc_id).slice(0, 8) : []
  const parsed = Number(newSize)
  const canRealloc = Number.isInteger(parsed) && parsed > 0

  return (
    <Card data-testid="inspector">
      <CardHeader title="Block inspector" action={alloc ? <Badge tone="info">allocated</Badge> : <Badge tone="ok">free</Badge>} />
      <dl className="px-4 py-2">
        <Row k="Allocation ID" v={alloc ? block.alloc_id : '—'} />
        <Row k="Requested size" v={alloc ? `${int(block.requested)} B` : '—'} />
        <Row k="Actual capacity" v={`${int(block.payload_capacity)} B (${formatBytes(block.payload_capacity)})`} />
        <Row k="Starting offset" v={`${block.payload_offset} (${hex(block.payload_offset)})`} />
        <Row k="Ending offset" v={`${blockEnd(block)} (${hex(blockEnd(block))})`} />
        <Row k="Header offset" v={`${block.header_offset} · ${headerBytes} B metadata`} />
        <Row k="Status" v={block.status} mono={false} />
        <Row k="Internal fragmentation" v={alloc ? `${block.internal_fragmentation} B (${pct(block.internal_fragmentation / block.payload_capacity)})` : '—'} />
        <Row k="Created by operation" v={alloc ? `#${block.created_op}` : '—'} />
      </dl>
      {alloc && (
        <div className="space-y-3 border-t border-border px-4 py-3">
          <div>
            <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted">History of #{block.alloc_id}</h3>
            <ul className="num space-y-0.5 text-xs">
              {related.length === 0 && <li className="text-muted">No recent operations in the loaded log window.</li>}
              {related.map((o) => <li key={o.seq} className={o.result_status === 'ok' ? '' : 'text-bad'}>#{o.seq} {opSummary(o)} → {o.result_status}</li>)}
            </ul>
          </div>
          <div className="flex gap-2">
            <Input aria-label="New size in bytes" placeholder="New size (B)" inputMode="numeric" value={newSize} onChange={(e) => setNewSize(e.target.value)} />
            <Button disabled={!canRealloc || busy} onClick={() => { onRealloc(block.alloc_id, parsed); setNewSize('') }}>Realloc</Button>
            <Button variant="danger" disabled={busy} onClick={() => onFree(block.alloc_id)} aria-label={`Free allocation ${block.alloc_id}`}><Trash2 size={14} /> Free</Button>
          </div>
        </div>
      )}
    </Card>
  )
}
