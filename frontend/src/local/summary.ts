/**
 * Port of backend/app/benchmarks/summary.py: an honest, data-derived summary of a benchmark run.
 * Built only from measured numbers; never names an overall winner; says when strategies are not comparable;
 * says when a timing gap is within noise; always lists caveats (plus the browser timer caveat in this build).
 */
import type { BenchmarkResult, BenchmarkRun, BenchmarkSummary } from '@/services/api'
import { latencyUnresolved } from '@/utils/benchmark'

const NOISE_GAP = 0.05
const NOISY_SPREAD = 0.20
const pct = (x: number) => `${Math.round(x * 100)}%`

const METRICS: [key: string, label: string, better: 'lower' | 'higher', source: 'metrics' | 'timing'][] = [
  ['alloc_failures', 'Failed allocations', 'lower', 'metrics'],
  ['external_fragmentation', 'External fragmentation (final)', 'lower', 'metrics'],
  ['avg_blocks_searched', 'Avg blocks searched per search', 'lower', 'metrics'],
  ['memory_utilization', 'Memory utilisation (final)', 'higher', 'metrics'],
  ['ops_per_second', 'Throughput (engine-timed ops/s)', 'higher', 'timing'],
  ['alloc_p50_ns', 'Allocation latency p50 (ns)', 'lower', 'timing'],
]

function value(r: BenchmarkResult, key: string, source: string): [number | null, number] {
  if (source === 'metrics') return [(r.metrics as Record<string, number>)[key] ?? null, 0]
  if (key === 'ops_per_second') {
    const a = r.timing.ops_per_second
    return [a.median, a.median ? (a.max - a.min) / a.median : 0]
  }
  const a = r.timing.alloc
  return a ? [a.median_ns, 0] : [null, 0]
}

export function summarize(run: BenchmarkRun & { timer_resolution_ns?: number }): BenchmarkSummary {
  const results = run.results
  const notes: string[] = []
  const observations: BenchmarkSummary['observations'] = []
  if (results.length < 2) {
    return { observations: [], notes: ['Only one strategy was run, so there is nothing to compare.'], caveats: caveats(run), comparable: true }
  }
  const failures = Object.fromEntries(results.map((r) => [r.strategy, r.metrics.alloc_failures]))
  const comparable = new Set(Object.values(failures)).size === 1
  if (!comparable) {
    notes.push('Strategies failed different numbers of allocations (' + Object.entries(failures).map(([k, v]) => `${k}: ${v}`).join(', ') +
      '). A strategy that fails more also executes fewer follow-up operations, so latency, throughput and ' +
      'fragmentation are NOT measured over identical work. Compare them with that in mind.')
  }
  if (results.some((r) => !r.heap_valid)) notes.push("WARNING: at least one final heap failed validation; treat this run's results as invalid.")
  if (results.some((r) => !r.deterministic_consistent)) {
    notes.push('WARNING: deterministic metrics differed between repetitions of the same strategy, which ' +
      'should be impossible; the results are unreliable.')
  }

  const leadersSeen = new Set<string>()
  for (const [key, label, better, source] of METRICS) {
    // Latencies below one browser clock tick read as 0 ns for every strategy: that is "not measurable", not a tie.
    if (key === 'alloc_p50_ns' && latencyUnresolved(run)) continue
    const vals: Record<string, number> = {}
    const spreads: Record<string, number> = {}
    for (const r of results) {
      const [v, sp] = value(r, key, source)
      if (v !== null) { vals[r.strategy] = v; spreads[r.strategy] = sp }
    }
    const vs = Object.values(vals)
    if (vs.length < 2) continue
    const best = better === 'lower' ? Math.min(...vs) : Math.max(...vs)
    const leaders = Object.keys(vals).filter((s) => vals[s] === best)
    const ordered = [...vs].sort((a, b) => (better === 'higher' ? b - a : a - b))
    const gap = ordered[0] ? Math.abs(ordered[1]! - ordered[0]) / Math.abs(ordered[0]) : ordered[1] === 0 ? 0 : 1
    let significance: 'clear' | 'tie' | 'within_noise' | 'noisy'
    if (new Set(vs).size === 1) significance = 'tie'
    else if (source === 'timing') {
      const noisy = Object.keys(vals).some((s) => spreads[s]! > NOISY_SPREAD)
      significance = gap < NOISE_GAP ? 'within_noise' : noisy ? 'noisy' : 'clear'
    } else significance = 'clear'
    if (significance === 'clear') leaders.forEach((l) => leadersSeen.add(l))
    observations.push({ metric: key, label, better, values: vals,
      leaders: significance === 'clear' || significance === 'noisy' ? leaders : [], significance,
      max_spread: source === 'timing' ? Math.max(...Object.values(spreads)) : null })
  }
  const clear = observations.filter((o) => o.significance === 'clear')
  if (leadersSeen.size > 1) notes.push('No single strategy leads on every metric in this run: the leaders differ per metric.')
  else if (!clear.length) notes.push('No metric shows a clear difference between the strategies on this workload and seed.')
  for (const o of observations) {
    if (o.significance === 'within_noise') {
      notes.push(`${o.label}: the gap between the two best strategies is under ${pct(NOISE_GAP)}, which is within run-to-run noise; no ranking is implied.`)
    } else if (o.significance === 'noisy') {
      notes.push(`${o.label}: repetitions varied by more than ${pct(NOISY_SPREAD)}; treat this ranking as unreliable.`)
    }
  }
  return { observations, notes, caveats: caveats(run), comparable }
}

function caveats(run: BenchmarkRun & { timer_resolution_ns?: number }): string[] {
  const out = [
    `Single workload (${run.workload}) with a single seed (${run.seed}); another workload or seed can rank ` +
    'the strategies differently. Run several seeds before drawing conclusions.',
    "Timing is from the engine's own monotonic clock around each call and includes its measured overhead" +
    (run.timer_overhead_ns ? ` (about ${Math.round(run.timer_overhead_ns)} ns per timed call)` : '') +
    '; it excludes UI and JavaScript time outside the engine. Absolute numbers depend on this machine and browser.',
    "Fragmentation, utilisation and counts are the heap's final state after the last operation.",
  ]
  if (run.timer_resolution_ns) {
    out.push(`This run executed in your browser (WebAssembly). The browser's clock ticks in steps of about ${run.timer_resolution_ns.toLocaleString('en-US')} ns, ` +
      'so per-call latency percentiles are rounded to that step and are not comparable with the native build; throughput sums many calls and is less affected. ' +
      'Deterministic metrics (failures, fragmentation, blocks searched) are exact.')
  }
  if ((run.config.num_ops ?? 0) < 1000) out.push('Very few operations were run; results are dominated by start-up effects.')
  return out
}
