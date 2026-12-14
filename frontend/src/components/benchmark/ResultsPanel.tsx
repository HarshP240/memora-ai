import { Download, Info, Stethoscope } from 'lucide-react'
import { Link } from 'react-router-dom'

import { Badge, Card, CardHeader } from '@/components/ui/primitives'
import { api, type BenchmarkRun, type BenchmarkSummary, strategyLabel } from '@/services/api'
import { formatNs, formatRate, spread } from '@/utils/benchmark'
import { formatBytes, int, pct } from '@/utils/format'

const SIGNIFICANCE: Record<string, { text: string; tone: 'ok' | 'neutral' | 'warn' }> = {
  clear: { text: 'clear difference', tone: 'ok' },
  tie: { text: 'tie', tone: 'neutral' },
  within_noise: { text: 'within noise: no ranking', tone: 'warn' },
  noisy: { text: 'noisy: unreliable', tone: 'warn' },
}

function fmt(metric: string, v: number): string {
  if (metric === 'ops_per_second') return formatRate(v)
  if (metric === 'alloc_p50_ns') return formatNs(v)
  if (metric === 'external_fragmentation' || metric === 'memory_utilization') return pct(v)
  if (metric === 'avg_blocks_searched') return v.toFixed(2)
  return int(v)
}

export function SummaryPanel({ summary }: { summary: BenchmarkSummary }) {
  return (
    <Card data-testid="bench-summary">
      <CardHeader title={<span>Summary <span className="text-xs font-normal text-muted">(generated from the measured numbers below; not AI)</span></span>} />
      <div className="space-y-4 p-4 pt-2 text-sm">
        {summary.notes.length > 0 && (
          <ul className="space-y-2">
            {summary.notes.map((n) => (
              <li key={n} className="flex gap-2"><Info size={16} className="mt-0.5 shrink-0 text-cyan" aria-hidden /><span>{n}</span></li>
            ))}
          </ul>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Which strategy has the better value per metric</caption>
            <thead className="text-muted"><tr><th className="py-1 pr-3">Metric</th><th className="pr-3">Better</th><th className="pr-3">Leader(s)</th><th className="pr-3">Evidence</th><th>Values</th></tr></thead>
            <tbody>
              {summary.observations.map((o) => (
                <tr key={o.metric} className="border-t border-border align-top">
                  <th scope="row" className="py-1.5 pr-3 font-medium">{o.label}</th>
                  <td className="pr-3 text-muted">{o.better}</td>
                  <td className="pr-3">{o.leaders.length ? o.leaders.map(strategyLabel).join(', ') : '—'}</td>
                  <td className="whitespace-nowrap pr-3"><Badge tone={SIGNIFICANCE[o.significance]!.tone}>{SIGNIFICANCE[o.significance]!.text}</Badge></td>
                  <td className="num text-muted">{Object.entries(o.values).map(([s, v]) => `${strategyLabel(s)} ${fmt(o.metric, v)}`).join(' · ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Caveats</h3>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted">{summary.caveats.map((c) => <li key={c}>{c}</li>)}</ul>
        </div>
      </div>
    </Card>
  )
}

export function ComparisonTable({ run }: { run: BenchmarkRun }) {
  const cols: { label: string; hint?: string; cell: (r: BenchmarkRun['results'][number]) => React.ReactNode }[] = [
    { label: 'Failed allocs', hint: 'capacity + fragmented', cell: (r) => <>{int(r.metrics.alloc_failures)} <span className="text-muted">({int(r.metrics.alloc_fail_capacity)} + {int(r.metrics.alloc_fail_fragmented)})</span></> },
    { label: 'Skipped follow-ups', hint: 'free/realloc of a slot whose allocation failed', cell: (r) => int(r.skipped) },
    { label: 'Ext. fragmentation', cell: (r) => pct(r.metrics.external_fragmentation) },
    { label: 'Int. fragmentation', cell: (r) => pct(r.metrics.internal_fragmentation_ratio) },
    { label: 'Utilisation', cell: (r) => pct(r.metrics.memory_utilization) },
    { label: 'Avg blocks searched', cell: (r) => r.metrics.avg_blocks_searched.toFixed(2) },
    { label: 'Splits / coalesces', cell: (r) => `${int(r.metrics.splits)} / ${int(r.metrics.coalesces)}` },
    { label: 'Throughput (median)', hint: 'min–max over repetitions', cell: (r) => <>{formatRate(r.timing.ops_per_second.median)} <span className="text-muted">±{pct(spread(r.timing.ops_per_second) / 2, 0)}</span></> },
    { label: 'Alloc p50 / p95 / p99', cell: (r) => (r.timing.alloc ? `${formatNs(r.timing.alloc.median_ns)} / ${formatNs(r.timing.alloc.p95_ns)} / ${formatNs(r.timing.alloc.p99_ns)}` : '—') },
  ]
  return (
    <Card>
      <CardHeader title="Comparison" />
      <div className="overflow-x-auto p-4 pt-2">
        <table className="num w-full whitespace-nowrap text-left text-xs" aria-label="Benchmark comparison">
          <thead className="text-muted">
            <tr><th className="py-1 pr-4">Strategy</th>{cols.map((c) => <th key={c.label} className="pr-4" title={c.hint}>{c.label}</th>)}<th>Checks</th></tr>
          </thead>
          <tbody>
            {run.results.map((r) => (
              <tr key={r.strategy} className="border-t border-border" data-testid={`row-${r.strategy}`}>
                <th scope="row" className="py-1.5 pr-4 font-medium">{strategyLabel(r.strategy)}</th>
                {cols.map((c) => <td key={c.label} className="pr-4">{c.cell(r)}</td>)}
                <td>{r.heap_valid && r.deterministic_consistent ? <Badge tone="ok">heap valid · repeatable</Badge> : <Badge tone="bad">check failed</Badge>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

export function RunHeader({ run }: { run: BenchmarkRun }) {
  const c = run.config
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3 p-4">
        <div className="min-w-0">
          <h2 className="font-semibold">{run.workload.replaceAll('_', ' ')} <span className="num text-sm font-normal text-muted">seed {run.seed}</span></h2>
          <p className="num mt-1 text-xs text-muted">
            {formatBytes(c.capacity)} heap · {int(c.num_ops)} ops · sizes {c.min_size}–{c.max_size} B · {run.repetitions} timed repetitions + {run.warmups} warm-up
            {run.op_counts && <> · {int(run.op_counts.alloc)} alloc / {int(run.op_counts.free)} free / {int(run.op_counts.realloc)} realloc</>}
          </p>
          {run.sequence_hash && <p className="num mt-1 break-all text-xs text-muted" title="sha256 of the logical operation sequence; equal hashes mean identical requests">sequence {run.sequence_hash.slice(0, 16)}… · engine v{run.engine_version}</p>}
        </div>
        {run.status === 'completed' && (
          <div className="flex gap-2">
            <Link className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-border/40" to={`/analyst?run=${run.id}`}><Stethoscope size={14} aria-hidden /> Explain this run</Link>
            <a className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-border/40" href={api.benchmarkExportUrl(run.id, 'csv')} download><Download size={14} aria-hidden /> CSV</a>
            <a className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-border/40" href={api.benchmarkExportUrl(run.id, 'json')} download><Download size={14} aria-hidden /> JSON</a>
          </div>
        )}
      </div>
    </Card>
  )
}
