import { Pause, Play, RotateCcw, StepForward } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Card, CardHeader, Input, Label, Select } from '@/components/ui/primitives'
import { keys } from '@/hooks/queries'
import { api, type Simulation } from '@/services/api'
import { applyOp, newRunnerState, type Executor, type PreviewOp, type RunnerState } from '@/utils/workloadRunner'
import { recordStats } from '@/utils/statsHistory'
import { useQuery, useQueryClient } from '@tanstack/react-query'

const SPEEDS = [{ label: 'Slow (1/s)', ms: 1000 }, { label: 'Normal (5/s)', ms: 200 }, { label: 'Fast (20/s)', ms: 50 }]
const MAX_OPS = 200

/** Replays a seeded workload, one logical operation at a time, against the ACTIVE simulation so the viewer can watch it. */
export function WorkloadRunner({ sim, disabled }: { sim: Simulation; disabled?: boolean }) {
  const qc = useQueryClient()
  const workloads = useQuery({ queryKey: ['workloads'], queryFn: api.workloads, staleTime: Infinity })
  const [key, setKey] = useState('random_alloc_free')
  const [seed, setSeed] = useState(1)
  const [count, setCount] = useState(60)
  const [speed, setSpeed] = useState(200)
  const [ops, setOps] = useState<PreviewOp[]>([])
  const [pos, setPos] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [counts, setCounts] = useState({ failed: 0, skipped: 0 })
  const st = useRef<RunnerState>(newRunnerState())
  const busy = useRef(false)
  const lastRefresh = useRef(0)

  const supported = sim.capacity_bytes >= 1024 && sim.capacity_bytes % 16 === 0
  const loaded = ops.length > 0

  const refresh = useCallback((force_ = false) => {
    const now = Date.now()
    if (!force_ && now - lastRefresh.current < 150) return   // throttle: at 20 ops/s we do not refetch 20 times
    lastRefresh.current = now
    void qc.invalidateQueries({ queryKey: keys.snapshot(sim.id) })
    void qc.invalidateQueries({ queryKey: keys.ops(sim.id) })
    void qc.invalidateQueries({ queryKey: keys.sims })
  }, [qc, sim.id])

  const reset = useCallback(() => { setPlaying(false); setOps([]); setPos(0); st.current = newRunnerState(); setCounts({ failed: 0, skipped: 0 }); setError(null) }, [])

  const load = async () => {
    reset()
    try {
      const p = await api.workloadPreview(key, seed, sim.capacity_bytes, Math.min(count, MAX_OPS))
      setOps(p.ops)
    } catch (e) { setError((e as Error).message) }
  }

  const exec = useMemo<Executor>(() => ({
    allocate: async (size) => (await api.allocate(sim.id, { size, zero_fill: false, repeat: 1 })).results[0]!,
    free: (id) => api.free(sim.id, id),
    realloc: (id, size) => api.reallocate(sim.id, id, size),
  }), [sim.id])

  const step = useCallback(async () => {
    if (busy.current || pos >= ops.length) return
    busy.current = true
    try {
      const r = await applyOp(ops[pos]!, st.current, exec)
      if (r) recordStats(sim.id, r.seq, r.stats)
      setPos((p) => p + 1)
      setCounts({ failed: st.current.failed, skipped: st.current.skipped })
      refresh(pos + 1 >= ops.length)
    } catch (e) { setPlaying(false); setError((e as Error).message) }
    finally { busy.current = false }
  }, [ops, pos, sim.id, refresh, exec])

  const running = playing && pos < ops.length   // derived: reaching the end stops playback without a state update
  useEffect(() => {
    if (!running) return
    const t = setTimeout(() => void step(), speed)
    return () => clearTimeout(t)
  }, [running, speed, step])

  return (
    <Card data-testid="workload-runner">
      <CardHeader title="Workload runner" />
      <div className="space-y-3 p-4 text-sm">
        <p className="text-xs text-muted">Replays a seeded workload step by step. Operations are applied to <b>{sim.name}</b> and appear in its log; reset the heap first for a clean run.</p>
        {!supported && <p role="alert" className="text-xs text-warn">The runner needs a heap of at least 1024 bytes that is a multiple of 16.</p>}
        <div><Label htmlFor="wl-key">Workload</Label>
          <Select id="wl-key" className="w-full" value={key} onChange={(e) => { setKey(e.target.value); reset() }}>
            {(workloads.data ?? [{ key, name: key }]).map((w) => <option key={w.key} value={w.key}>{w.name}</option>)}
          </Select></div>
        <div className="grid grid-cols-2 gap-2">
          <div><Label htmlFor="wl-seed">Seed</Label><Input id="wl-seed" type="number" min={0} value={seed} onChange={(e) => { setSeed(Math.max(0, Math.floor(Number(e.target.value)))); reset() }} /></div>
          <div><Label htmlFor="wl-ops">Operations (≤ {MAX_OPS})</Label><Input id="wl-ops" type="number" min={1} max={MAX_OPS} value={count} onChange={(e) => { setCount(Math.min(MAX_OPS, Math.max(1, Math.floor(Number(e.target.value) || 1)))); reset() }} /></div>
        </div>
        <div><Label htmlFor="wl-speed">Speed</Label>
          <Select id="wl-speed" className="w-full" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            {SPEEDS.map((x) => <option key={x.ms} value={x.ms}>{x.label}</option>)}
          </Select></div>
        <div className="flex flex-wrap gap-2">
          {!loaded
            ? <Button variant="primary" disabled={disabled || !supported} onClick={() => void load()}>Load workload</Button>
            : <>
                <Button variant="primary" disabled={disabled || pos >= ops.length} onClick={() => setPlaying(!running)}>
                  {running ? <><Pause size={14} /> Pause</> : <><Play size={14} /> Play</>}</Button>
                <Button variant="secondary" disabled={disabled || running || pos >= ops.length} onClick={() => void step()}><StepForward size={14} /> Step</Button>
                <Button variant="ghost" onClick={reset}><RotateCcw size={14} /> Discard</Button>
              </>}
        </div>
        {error && <p role="alert" className="text-xs text-bad">{error}</p>}
        {loaded && (
          <p className="font-mono text-xs" data-testid="runner-progress" aria-live="polite">
            {pos} / {ops.length} ops · {counts.failed} failed · {counts.skipped} skipped
          </p>
        )}
      </div>
    </Card>
  )
}
