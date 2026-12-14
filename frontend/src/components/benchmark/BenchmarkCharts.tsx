import { Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

import { Card, CardHeader } from '@/components/ui/primitives'
import { type BenchmarkRun, strategyLabel } from '@/services/api'
import { formatNs, formatRate, latencyUnresolved, STRATEGY_STYLE, timerResolutionNs, trendRows } from '@/utils/benchmark'

const tip = { contentStyle: { background: 'var(--card)', border: '1px solid var(--border)', fontSize: 12 }, cursor: { fill: 'var(--border)', opacity: 0.3 } }
const axis = { stroke: 'var(--muted)', fontSize: 11 }

function Chart({ title, note, label, children }: { title: string; note?: string; label: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader title={title} />
      <figure aria-label={label} className="p-4 pt-2">
        <div className="h-60">{children}</div>
        {note && <figcaption className="mt-2 text-xs text-muted">{note}</figcaption>}
      </figure>
    </Card>
  )
}

/** Lazy-loaded (Recharts is large). Every number comes from the stored run; nothing is derived client-side
 *  except unit conversion. Strategies are named on the axis or legend, never identified by colour alone. */
export default function BenchmarkCharts({ run }: { run: BenchmarkRun }) {
  const rows = run.results.map((r) => ({
    key: r.strategy, name: strategyLabel(r.strategy),
    ops: r.timing.ops_per_second.median, opsMin: r.timing.ops_per_second.min, opsMax: r.timing.ops_per_second.max,
    failCap: r.metrics.alloc_fail_capacity, failFrag: r.metrics.alloc_fail_fragmented,
    search: r.metrics.avg_blocks_searched,
    p50: r.timing.alloc?.median_ns ?? 0, p95: r.timing.alloc?.p95_ns ?? 0, p99: r.timing.alloc?.p99_ns ?? 0,
  }))
  const frag = trendRows(run.results, 'external_fragmentation')
  const util = trendRows(run.results, 'memory_utilization')
  const lines = (data: ReturnType<typeof trendRows>) => (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={data}>
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
        <XAxis dataKey="op" {...axis} />
        <YAxis {...axis} unit="%" domain={[0, 100]} />
        <Tooltip {...tip} formatter={(v) => `${v}%`} labelFormatter={(l) => `after ${l} operations`} />
        <Legend wrapperStyle={{ fontSize: 12 }} formatter={(v) => strategyLabel(String(v))} />
        {run.results.map((r) => (
          <Line key={r.strategy} type="monotone" dataKey={r.strategy} stroke={STRATEGY_STYLE[r.strategy]?.color} strokeDasharray={STRATEGY_STYLE[r.strategy]?.dash}
            dot={false} strokeWidth={2} isAnimationActive={false} />
        ))}
      </LineChart>
    </ResponsiveContainer>
  )

  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="bench-charts">
      <Chart title="Throughput (engine-timed ops/s)" label="Bar chart of median throughput per strategy"
        note="Median over repetitions; hover for min–max. Machine-dependent; differences under ~5% are noise.">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="name" interval={0} {...axis} /><YAxis {...axis} tickFormatter={formatRate} width={84} />
            <Tooltip {...tip} formatter={(v) => formatRate(Number(v))}
              labelFormatter={(l) => { const r = rows.find((x) => x.name === l); return r ? `${l} (min ${formatRate(r.opsMin)}, max ${formatRate(r.opsMax)})` : String(l) }} />
            <Bar dataKey="ops" name="ops/s (median)" isAnimationActive={false}>
              {rows.map((r) => <Cell key={r.key} fill={STRATEGY_STYLE[r.key]?.color} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </Chart>

      <Chart title="Failed allocations" label="Stacked bar chart of failed allocations by cause per strategy"
        note="Capacity: total free memory was too small. Fragmented: enough total free memory but no single block fit.">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="name" interval={0} {...axis} /><YAxis {...axis} allowDecimals={false} />
            <Tooltip {...tip} /><Legend wrapperStyle={{ fontSize: 12 }} />
            <Bar dataKey="failCap" name="Capacity" stackId="f" fill="var(--danger)" isAnimationActive={false} />
            <Bar dataKey="failFrag" name="Fragmented" stackId="f" fill="var(--warning)" isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </Chart>

      <Chart title="Allocation latency percentiles" label="Grouped bar chart of allocation latency p50, p95 and p99 per strategy, log scale"
        note="Log scale. Includes the timer's own overhead; excludes API and Python time.">
        {latencyUnresolved(run) ? (
          <p className="flex h-full items-center justify-center px-6 text-center text-sm text-muted">
            Not measurable in this browser: every allocation took less than one tick of the browser&apos;s clock
            (~{formatNs(timerResolutionNs(run) ?? 0)}), so each sample reads 0 ns. Throughput and the deterministic metrics are still valid.
          </p>
        ) : (
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="name" interval={0} {...axis} />
            <YAxis {...axis} scale="log" domain={[10, 'auto']} allowDataOverflow tickFormatter={formatNs} width={72} />
            <Tooltip {...tip} formatter={(v) => formatNs(Number(v))} /><Legend wrapperStyle={{ fontSize: 12 }} />
            <Bar dataKey="p50" name="p50" fill="var(--primary)" isAnimationActive={false} />
            <Bar dataKey="p95" name="p95" fill="var(--warning)" isAnimationActive={false} />
            <Bar dataKey="p99" name="p99" fill="var(--danger)" isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
        )}
      </Chart>

      <Chart title="Average blocks searched" label="Bar chart of average free blocks examined per search, per strategy"
        note="Deterministic: identical on every repetition. Measures search work independent of timer noise.">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="name" interval={0} {...axis} /><YAxis {...axis} />
            <Tooltip {...tip} formatter={(v) => Number(v).toFixed(2)} />
            <Bar dataKey="search" name="blocks / search" isAnimationActive={false}>
              {rows.map((r) => <Cell key={r.key} fill={STRATEGY_STYLE[r.key]?.color} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </Chart>

      <Chart title="External fragmentation over time" label="Line chart of external fragmentation percentage over the operation sequence"
        note="Sampled on an untimed pass over the same operations. 1 − largest free block ÷ total free; 0 when nothing is free.">
        {lines(frag)}
      </Chart>
      <Chart title="Memory utilisation over time" label="Line chart of memory utilisation percentage over the operation sequence"
        note="Requested bytes ÷ heap capacity, sampled on the same untimed pass.">
        {lines(util)}
      </Chart>
    </div>
  )
}
