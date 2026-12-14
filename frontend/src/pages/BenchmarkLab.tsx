import { FlaskConical, Play, Trash2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'

import { ComparisonTable, RunHeader, SummaryPanel } from '@/components/benchmark/ResultsPanel'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader, EmptyState, ErrorState, Input, Label, Select, Skeleton } from '@/components/ui/primitives'
import { useBenchmarkList, useBenchmarkRun, useCreateBenchmark, useDeleteBenchmark, useWorkloads } from '@/hooks/queries'
import { type Strategy, STRATEGIES, type Workload } from '@/services/api'
import { type WorkloadForm, validateForm } from '@/utils/benchmark'

const BenchmarkCharts = lazy(() => import('@/components/benchmark/BenchmarkCharts'))

const formFor = (w: Workload, prev?: Pick<WorkloadForm, 'seed' | 'repetitions'>): WorkloadForm => ({
  workload: w.key, seed: prev?.seed ?? '1', repetitions: prev?.repetitions ?? '5',
  capacity: String(w.capacity), num_ops: String(w.num_ops), min_size: String(w.min_size), max_size: String(w.max_size),
  p_alloc: String(w.p_alloc), p_free: String(w.p_free), p_realloc: String(w.p_realloc),
})

function Field({ id, label, error, hint, ...p }: { id: keyof WorkloadForm; label: string; error?: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} inputMode="numeric" aria-invalid={!!error} aria-describedby={error ? `${id}-err` : undefined} className="num" {...p} />
      {error ? <p id={`${id}-err`} role="alert" className="mt-1 text-xs text-bad">{error}</p> : hint ? <p className="mt-1 text-xs text-muted">{hint}</p> : null}
    </div>
  )
}

function ConfigCard({ workloads, onRun, busy }: { workloads: Workload[]; onRun: (form: WorkloadForm, strategies: Strategy[]) => void; busy: boolean }) {
  const [form, setForm] = useState<WorkloadForm>(() => formFor(workloads[0]!))
  const [strategies, setStrategies] = useState<Strategy[]>(STRATEGIES.map((s) => s.value))
  const selected = workloads.find((w) => w.key === form.workload)!
  const errors = useMemo(() => validateForm(form, strategies), [form, strategies])
  const invalid = Object.keys(errors).length > 0
  const set = (k: keyof WorkloadForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }))

  return (
    <Card>
      <CardHeader title="Configure" />
      <form className="space-y-3 p-4 pt-2" onSubmit={(e) => { e.preventDefault(); if (!invalid) onRun(form, strategies) }}>
        <div>
          <Label htmlFor="workload">Workload</Label>
          <Select id="workload" value={form.workload} onChange={(e) => setForm(formFor(workloads.find((w) => w.key === e.target.value)!, form))}>
            {workloads.map((w) => <option key={w.key} value={w.key}>{w.name}</option>)}
          </Select>
          <p className="mt-1 text-xs text-muted" data-testid="workload-description">{selected.description}</p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field id="seed" label="Seed" value={form.seed} onChange={set('seed')} error={errors.seed} hint="Same seed = same requests" />
          <Field id="repetitions" label="Repetitions" value={form.repetitions} onChange={set('repetitions')} error={errors.repetitions} hint="Timed runs per strategy" />
        </div>
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-muted">Strategies</legend>
          <div className="grid grid-cols-2 gap-1">
            {STRATEGIES.map((s) => (
              <label key={s.value} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={strategies.includes(s.value)}
                  onChange={(e) => setStrategies((cur) => (e.target.checked ? STRATEGIES.map((x) => x.value).filter((v) => v === s.value || cur.includes(v)) : cur.filter((v) => v !== s.value)))} />
                {s.label}
              </label>
            ))}
          </div>
          {errors.strategies && <p role="alert" className="mt-1 text-xs text-bad">{errors.strategies}</p>}
        </fieldset>
        <details className="rounded-md border border-border p-3">
          <summary className="cursor-pointer text-sm font-medium">Workload parameters</summary>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field id="capacity" label="Heap capacity (bytes)" value={form.capacity} onChange={set('capacity')} error={errors.capacity} />
            <Field id="num_ops" label="Operations" value={form.num_ops} onChange={set('num_ops')} error={errors.num_ops} />
            <Field id="min_size" label="Min size (B)" value={form.min_size} onChange={set('min_size')} error={errors.min_size} />
            <Field id="max_size" label="Max size (B)" value={form.max_size} onChange={set('max_size')} error={errors.max_size} />
            <Field id="p_alloc" label="Alloc weight" value={form.p_alloc} onChange={set('p_alloc')} error={errors.p_alloc} />
            <Field id="p_free" label="Free weight" value={form.p_free} onChange={set('p_free')} error={errors.p_free} />
            <Field id="p_realloc" label="Realloc weight" value={form.p_realloc} onChange={set('p_realloc')} error={errors.p_realloc} />
          </div>
          <p className="mt-2 text-xs text-muted">Weights are relative (normalised by their sum). Workloads with phases (fragmentation stress, sequential) ignore them.</p>
        </details>
        <Button type="submit" variant="primary" className="w-full" disabled={invalid || busy}><Play size={14} aria-hidden /> {busy ? 'Starting…' : 'Run benchmark'}</Button>
      </form>
    </Card>
  )
}

function History({ selected, onSelect }: { selected?: string; onSelect: (id: string) => void }) {
  const list = useBenchmarkList()
  const del = useDeleteBenchmark()
  const items = list.data?.items ?? []
  return (
    <Card>
      <CardHeader title="Previous runs" />
      <div className="p-2 pt-0">
        {items.length === 0 ? <p className="p-3 text-xs text-muted">No runs yet.</p> : (
          <ul>
            {items.map((r) => (
              <li key={r.id} className={`flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs ${r.id === selected ? 'bg-border/50' : ''}`}>
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(r.id)} aria-current={r.id === selected}>
                  <span className="block truncate font-medium">{r.workload.replaceAll('_', ' ')}</span>
                  <span className="num text-muted">seed {r.seed} · {new Date(r.created_at).toLocaleString()}</span>
                </button>
                <Badge tone={r.status === 'completed' ? 'ok' : r.status === 'failed' ? 'bad' : 'info'}>{r.status}</Badge>
                <button type="button" aria-label={`Delete run ${r.workload.replaceAll('_', ' ')} seed ${r.seed}`} className="text-muted hover:text-bad disabled:opacity-40"
                  disabled={r.status === 'queued' || r.status === 'running'} onClick={() => del.mutate(r.id)}><Trash2 size={14} /></button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  )
}

function Results({ id }: { id: string }) {
  const q = useBenchmarkRun(id)
  if (q.isError) return <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
  if (!q.data) return <Skeleton className="h-64" />
  const run = q.data
  if (run.status === 'queued' || run.status === 'running')
    return (
      <Card><div className="p-8 text-center" role="status" aria-live="polite" data-testid="bench-running">
        <p className="font-medium">{run.status === 'queued' ? 'Queued…' : 'Running in an isolated process…'}</p>
        <p className="mt-1 text-sm text-muted">Each strategy replays the same {run.config.num_ops.toLocaleString('en-US')} operations: one untimed trace pass, {run.warmups} warm-up and {run.repetitions} timed repetitions.</p>
      </div></Card>
    )
  if (run.status === 'failed')
    return <Card><div className="p-6" role="alert" data-testid="bench-failed"><p className="font-medium text-bad">This run failed.</p><pre className="mt-2 whitespace-pre-wrap text-xs text-muted">{run.error}</pre></div></Card>
  return (
    <div className="space-y-4">
      <RunHeader run={run} />
      {run.summary && <SummaryPanel summary={run.summary} />}
      <ComparisonTable run={run} />
      <Suspense fallback={<Skeleton className="h-64" />}><BenchmarkCharts run={run} /></Suspense>
    </div>
  )
}

export default function BenchmarkLab() {
  const workloads = useWorkloads()
  const [params, setParams] = useSearchParams()
  const runId = params.get('run') ?? undefined
  const select = (id: string) => setParams({ run: id })
  const create = useCreateBenchmark(select)
  useEffect(() => { document.title = 'Benchmark Lab · Memora AI' }, [])

  if (workloads.isError) return <ErrorState message={workloads.error.message} onRetry={() => workloads.refetch()} />
  if (!workloads.data) return <div className="space-y-4"><Skeleton className="h-24" /><Skeleton className="h-64" /></div>
  if (workloads.data.length === 0) return <ErrorState message="The server returned no benchmark workloads." onRetry={() => workloads.refetch()} />

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">Benchmark Lab</h1>
        <p className="text-sm text-muted">Replay one seeded request sequence against each strategy. Results are measured on this machine and apply only to the workload and seed shown.</p>
      </div>
      <div className="grid gap-5 lg:grid-cols-[22rem_1fr]">
        <div className="space-y-4">
          <ConfigCard workloads={workloads.data} busy={create.isPending}
            onRun={(f, strategies) => create.mutate({
              workload: f.workload, seed: Number(f.seed), repetitions: Number(f.repetitions), warmups: 1, strategies,
              capacity: Number(f.capacity), num_ops: Number(f.num_ops), min_size: Number(f.min_size), max_size: Number(f.max_size),
              p_alloc: Number(f.p_alloc), p_free: Number(f.p_free), p_realloc: Number(f.p_realloc),
            })} />
          <History selected={runId} onSelect={select} />
        </div>
        <div className="min-w-0">
          {runId ? <Results id={runId} /> : (
            <Card><EmptyState icon={<FlaskConical size={32} />} title="No run selected">
              Pick a workload and press Run benchmark. Nothing is shown here until the C engine has actually produced the numbers.
            </EmptyState></Card>
          )}
        </div>
      </div>
    </div>
  )
}
