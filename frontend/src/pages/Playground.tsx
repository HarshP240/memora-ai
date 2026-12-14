import { AlertTriangle, X } from 'lucide-react'
import { useMemo, useState } from 'react'

import { AllocationControls } from '@/components/AllocationControls'
import { BlockInspector } from '@/components/BlockInspector'
import { BlockTable, HeapGrid, HorizontalHeap, Legend, OpTimeline } from '@/components/HeapViews'
import { OperationHistory } from '@/components/OperationHistory'
import { WorkloadRunner } from '@/components/WorkloadRunner'
import { StatsCard } from '@/components/StatsPanel'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/dialog'
import { Card, CardHeader, EmptyState, ErrorState, Skeleton } from '@/components/ui/primitives'
import { useAllocate, useFree, useOperations, useRealloc, useReset, useSnapshot, useUpdateSimulation } from '@/hooks/queries'
import { useShell } from '@/pages/context'
import { cn } from '@/utils/cn'
import { type Block, blockKey } from '@/utils/heap'

type View = 'bar' | 'grid' | 'table' | 'timeline'
const VIEWS: { id: View; label: string }[] = [
  { id: 'bar', label: 'Horizontal' }, { id: 'grid', label: 'Grid' }, { id: 'table', label: 'Table' }, { id: 'timeline', label: 'Timeline' },
]

export default function Playground() {
  const { active, loading, error, refetch, openCreate } = useShell()
  const [view, setView] = useState<View>('bar')
  const [zoom, setZoom] = useState(1)
  const [sel, setSel] = useState<{ sim: string; key: string } | null>(null)
  const [dismissedFail, setDismissedFail] = useState(0)
  const [confirmReset, setConfirmReset] = useState(false)

  const snap = useSnapshot(active?.id)
  const ops = useOperations(active?.id, 200)
  const allocate = useAllocate(active?.id)
  const free = useFree(active?.id)
  const realloc = useRealloc(active?.id)
  const reset = useReset(active?.id)
  const update = useUpdateSimulation()
  const busy = allocate.isPending || free.isPending || realloc.isPending || reset.isPending || update.isPending

  // The selection belongs to one simulation, and a block that no longer exists (freed, merged, reset) simply resolves
  // to null: both are derived, so no effect has to clear anything.
  const selKey = sel && sel.sim === active?.id ? sel.key : null
  const selected: Block | null = useMemo(
    () => snap.data?.blocks.find((b) => blockKey(b) === selKey) ?? null, [snap.data, selKey])

  if (error) return <ErrorState message={error.message} onRetry={refetch} />
  if (loading) return <Skeleton className="h-96" />
  if (!active)
    return <Card><EmptyState title="No simulation selected">Create a simulation to use the playground.
      <div className="mt-4"><Button variant="primary" onClick={openCreate}>New simulation</Button></div></EmptyState></Card>

  const latest = ops.data?.items[0]
  const showFail = latest && latest.result_status !== 'ok' && latest.seq > dismissedFail
  const select = (b: Block) => setSel({ sim: active.id, key: blockKey(b) })

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="min-w-0 space-y-5">
        {showFail && latest && (
          <div role="alert" data-testid="failure-banner" className="flex items-start gap-3 rounded-lg border border-danger/50 bg-danger/10 px-4 py-3 text-sm">
            <AlertTriangle size={18} className="mt-0.5 shrink-0 text-bad" aria-hidden />
            <div className="flex-1">
              <strong className="text-bad">Operation #{latest.seq} failed: {latest.result_status}</strong>
              <p className="text-muted">{failureHelp(latest.result_status)}</p>
            </div>
            <Button variant="ghost" size="icon" aria-label="Dismiss" onClick={() => setDismissedFail(latest.seq)}><X size={14} /></Button>
          </div>
        )}

        <Card>
          <CardHeader title={<span>{active.name}</span>} action={
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {view === 'bar' && (
                <label className="flex items-center gap-2 text-xs text-muted">Zoom
                  <input type="range" min={1} max={32} step={1} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} aria-label="Zoom" className="w-24" />
                  <span className="num w-8">{zoom}×</span>
                </label>
              )}
              <div role="tablist" aria-label="Heap view" className="flex rounded-md border border-border p-0.5">
                {VIEWS.map((v) => (
                  <button key={v.id} role="tab" aria-selected={view === v.id} onClick={() => setView(v.id)}
                    className={cn('rounded px-2.5 py-1 text-xs', view === v.id ? 'bg-primary text-white' : 'text-muted hover:text-fg')}>{v.label}</button>
                ))}
              </div>
            </div>} />
          <div className="space-y-3 p-4">
            {snap.isError && <ErrorState message={(snap.error as Error).message} onRetry={() => snap.refetch()} />}
            {!snap.data ? <Skeleton className="h-24" /> : (
              <>
                {view === 'bar' && <HorizontalHeap snapshot={snap.data} selectedKey={selKey} onSelect={select} zoom={zoom} />}
                {view === 'grid' && <HeapGrid snapshot={snap.data} selectedKey={selKey} onSelect={select} />}
                {view === 'table' && <BlockTable snapshot={snap.data} selectedKey={selKey} onSelect={select} />}
                {view === 'timeline' && <OpTimeline ops={ops.data?.items ?? []} onPick={(id) => {
                  const b = snap.data.blocks.find((x) => x.alloc_id === id && x.status === 'allocated'); if (b) select(b) }} />}
                {view === 'bar' && zoom === 1 && snap.data.blocks.length > 40 && <p className="text-xs text-muted">Many small blocks? Raise the zoom, or use the Table view to inspect every block.</p>}
              </>
            )}
            <Legend />
          </div>
        </Card>

        {snap.data && <StatsCard stats={snap.data.stats} />}
        <OperationHistory ops={ops.data?.items ?? []} />
      </div>

      <div className="space-y-5">
        <AllocationControls sim={active} busy={busy}
          onAllocate={(v) => allocate.mutate(v)}
          onStrategy={(strategy) => update.mutate({ id: active.id, strategy })}
          onReset={() => setConfirmReset(true)} />
        <WorkloadRunner key={active.id} sim={active} disabled={busy} />
        <BlockInspector block={selected} headerBytes={snap.data?.header_bytes_per_block ?? 48} ops={ops.data?.items ?? []} busy={busy}
          onFree={(id) => free.mutate(id)} onRealloc={(id, size) => realloc.mutate({ id, size })} />
      </div>

      <ConfirmDialog open={confirmReset} onOpenChange={setConfirmReset} title="Reset the heap?"
        description="All allocations are discarded and ids restart at 1. The operation log keeps the reset, so history stays replayable."
        confirmLabel="Reset heap" onConfirm={() => reset.mutate()} />
    </div>
  )
}

function failureHelp(status: string): string {
  switch (status) {
    case 'oom_fragmented': return 'Enough free memory exists in total, but no single free block is large enough: external fragmentation. Free or coalesce neighbouring blocks, or try a different algorithm.'
    case 'oom_capacity': return 'The request is larger than all remaining free memory. This is a capacity problem, not fragmentation.'
    case 'double_free': return 'That allocation was already freed. The engine detected it without corrupting the heap.'
    case 'invalid_id': return 'No allocation with that id was ever issued.'
    default: return 'See the operation history for details.'
  }
}
