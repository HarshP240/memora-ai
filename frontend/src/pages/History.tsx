import { ChevronLeft, ChevronRight, History as HistoryIcon, Pencil, Play, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'

import { HorizontalHeap, Legend } from '@/components/HeapViews'
import { StatsPanel } from '@/components/StatsPanel'
import { Button } from '@/components/ui/button'
import { ConfirmDialog, Dialog } from '@/components/ui/dialog'
import { Badge, Card, CardHeader, EmptyState, ErrorState, Input, Label, Skeleton } from '@/components/ui/primitives'
import { useDebounced } from '@/hooks/useDebounced'
import { keys, useReplay, useSimSearch } from '@/hooks/queries'
import { useQueryClient } from '@tanstack/react-query'
import { api, strategyLabel, type Simulation } from '@/services/api'
import { formatBytes, int } from '@/utils/format'
import { useShell } from '@/pages/context'

function ReplayPanel({ sim }: { sim: Simulation }) {
  const [upto, setUpto] = useState(sim.op_count)
  const bounded = Math.min(Math.max(upto, 1), sim.op_count)
  const settled = useDebounced(bounded, 200)   // dragging the slider must not fire a replay per pixel
  const replay = useReplay(sim.id, settled)
  return (
    <Card className="p-4" data-testid="replay-panel">
      <CardHeader title={`Replay: ${sim.name}`} action={<Badge tone="info">Read-only</Badge>} />
      <p className="mb-3 text-xs text-muted">
        The heap is rebuilt from the saved operation log on a throw-away engine process. Nothing here changes the simulation.
      </p>
      <div className="mb-3 flex items-center gap-2">
        <Button size="icon" variant="secondary" aria-label="Previous operation" disabled={bounded <= 1} onClick={() => setUpto(bounded - 1)}><ChevronLeft size={16} /></Button>
        <label htmlFor="replay-slider" className="sr-only">Operation number</label>
        <input id="replay-slider" type="range" min={1} max={sim.op_count} value={bounded} onChange={(e) => setUpto(Number(e.target.value))} className="min-w-0 flex-1 accent-primary" />
        <Button size="icon" variant="secondary" aria-label="Next operation" disabled={bounded >= sim.op_count} onClick={() => setUpto(bounded + 1)}><ChevronRight size={16} /></Button>
        <span className="w-28 text-right font-mono text-xs" aria-live="polite">op {int(bounded)} / {int(sim.op_count)}</span>
      </div>
      {replay.isError && <ErrorState message={(replay.error as Error).message} onRetry={() => replay.refetch()} />}
      {!replay.data && !replay.isError && <Skeleton className="h-24" />}
      {replay.data && (
        <div className={replay.isPlaceholderData ? 'opacity-60' : ''}>
          <p className="mb-2 text-sm" data-testid="replay-op">
            <span className="font-mono">#{replay.data.operation.seq}</span> {replay.data.operation.kind}
            {replay.data.operation.size != null && <> {replay.data.operation.size} B</>} →{' '}
            <Badge tone={replay.data.operation.result_status === 'ok' ? 'ok' : 'bad'}>{replay.data.operation.result_status}</Badge>
          </p>
          <HorizontalHeap snapshot={replay.data.snapshot} />
          <div className="mt-2"><Legend /></div>
          <div className="mt-3"><StatsPanel stats={replay.data.snapshot.stats} /></div>
        </div>
      )}
    </Card>
  )
}

export default function History() {
  const { active } = useShell()
  const nav = useNavigate()
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const dq = useDebounced(q, 250)
  const list = useSimSearch(dq.trim())
  const [replaying, setReplaying] = useState<Simulation | null>(null)
  const [renaming, setRenaming] = useState<Simulation | null>(null)
  const [newName, setNewName] = useState('')
  const [deleting, setDeleting] = useState<Simulation | null>(null)

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['simulations'] }), qc.invalidateQueries({ queryKey: keys.sims })])
  const open = (s: Simulation) => { localStorage.setItem('memora.activeSim', s.id); void qc.invalidateQueries({ queryKey: keys.sims }); nav('/playground') }
  const rename = async () => {
    if (!renaming || !newName.trim()) return
    try { await api.updateSimulation(renaming.id, { name: newName.trim() }); toast.success('Renamed'); setRenaming(null); await refresh() }
    catch (e) { toast.error((e as Error).message) }
  }
  const remove = async (s: Simulation) => {
    try { await api.deleteSimulation(s.id); toast.success(`Deleted “${s.name}”`); if (replaying?.id === s.id) setReplaying(null); await refresh() }
    catch (e) { toast.error((e as Error).message) }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Simulation History</h1>
        <p className="text-sm text-muted">Every simulation is stored as an append-only operation log. Replay any point in it, or open it to continue.</p>
      </div>
      <div className="max-w-sm">
        <Label htmlFor="sim-search">Search by name</Label>
        <Input id="sim-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search simulations…" />
      </div>
      {list.isError && <ErrorState message={(list.error as Error).message} onRetry={() => list.refetch()} />}
      {list.isPending && <Skeleton className="h-32" />}
      {list.data && list.data.length === 0 && (
        <Card><EmptyState icon={<HistoryIcon />} title={dq ? 'No simulations match' : 'No simulations yet'}>{dq ? 'Try a different search.' : 'Create one from the header to see it here.'}</EmptyState></Card>
      )}
      {list.data && list.data.length > 0 && (
        <Card className="relative overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Simulations</caption>
            <thead><tr className="border-b border-border text-left text-xs text-muted">
              <th scope="col" className="px-3 py-2">Name</th><th scope="col" className="px-3 py-2">Strategy</th>
              <th scope="col" className="px-3 py-2">Heap</th><th scope="col" className="px-3 py-2 text-right">Operations</th>
              <th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.data.map((s) => (
                <tr key={s.id} className="border-b border-border last:border-0">
                  <td className="px-3 py-2">{s.name}{active?.id === s.id && <Badge tone="info" className="ml-2">active</Badge>}</td>
                  <td className="whitespace-nowrap px-3 py-2">{strategyLabel(s.strategy)}</td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono">{formatBytes(s.capacity_bytes)}</td>
                  <td className="px-3 py-2 text-right font-mono">{int(s.op_count)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <Button size="sm" variant="secondary" disabled={s.op_count < 1} onClick={() => setReplaying(s)} aria-label={`Replay ${s.name}`}><Play size={14} /> Replay</Button>{' '}
                    <Button size="sm" variant="secondary" onClick={() => open(s)} aria-label={`Open ${s.name}`}>Open</Button>{' '}
                    <Button size="icon" variant="ghost" onClick={() => { setRenaming(s); setNewName(s.name) }} aria-label={`Rename ${s.name}`}><Pencil size={14} /></Button>
                    <Button size="icon" variant="ghost" onClick={() => setDeleting(s)} aria-label={`Delete ${s.name}`}><Trash2 size={14} /></Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {replaying && <ReplayPanel key={replaying.id} sim={replaying} />}
      <Dialog open={!!renaming} onOpenChange={(o) => !o && setRenaming(null)} title="Rename simulation">
        <form onSubmit={(e) => { e.preventDefault(); void rename() }} className="space-y-3">
          <Label htmlFor="rename-input">Name</Label>
          <Input id="rename-input" value={newName} maxLength={120} onChange={(e) => setNewName(e.target.value)} autoFocus />
          <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setRenaming(null)}>Cancel</Button><Button type="submit" variant="primary" disabled={!newName.trim()}>Save</Button></div>
        </form>
      </Dialog>
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)} title="Delete this simulation?"
        description="Its heap and full operation log are permanently removed." confirmLabel="Delete"
        onConfirm={() => { if (deleting) void remove(deleting) }} />
    </div>
  )
}
