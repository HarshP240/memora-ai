/**
 * Port of backend/app/diagnostics/{rules,benchmark_rules}.py and the offline narrative from app/ai/providers.py.
 * Deterministic: rules over measured engine data only. Thresholds are the same named constants as the backend.
 */
import type { components } from '@/types/api'
import type { BenchmarkRun, Diagnostics, Finding, Narrative } from '@/services/api'

import { median } from './runner'

type Evidence = components['schemas']['Evidence']
type Unit = Evidence['unit']
type Stats = Record<string, number>
interface BlockLike { status: string; payload_capacity: number }

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 } as const
const NOTE = 'Computed by deterministic rules from measured engine data; no AI involved.'
const sortFindings = (F: Finding[]) => F.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])

// ------------------------------------------------------------------ heap rules (rules.py)
const EXT_FRAG_WARN = 0.50, EXT_FRAG_CRIT = 0.75, INT_FRAG_WARN = 0.15, METADATA_WARN = 0.15, UTILIZATION_WARN = 0.90
const SMALL_HOLE_BYTES = 256, MANY_HOLES = 8, SEARCH_COST_WARN = 32.0, MIN_SEARCHES_FOR_COST = 20
const REALLOC_MOVE_SHARE = 0.5, MIN_REALLOCS = 5
const HOLE_BUCKETS: [string, number, number | null][] = [['≤ 64 B', 0, 64], ['65–256 B', 65, 256], ['257 B–1 KiB', 257, 1024],
  ['1–4 KiB', 1025, 4096], ['> 4 KiB', 4097, null]]
const RATIOS = new Set(['external_fragmentation', 'internal_fragmentation_ratio', 'memory_utilization', 'allocation_success_rate'])

export function holeHistogram(blocks: BlockLike[]): Diagnostics['hole_histogram'] {
  const holes = blocks.filter((b) => b.status === 'free').map((b) => b.payload_capacity)
  return HOLE_BUCKETS.map(([label, lo, hi]) => {
    const sel = holes.filter((h) => h >= lo && (hi === null || h <= hi))
    return { label, min_bytes: lo, max_bytes: hi, count: sel.length, total_bytes: sel.reduce((a, b) => a + b, 0) }
  })
}

function ev(stats: Stats, ...names: string[]): Evidence[] {
  return names.map((n) => {
    const unit: Unit = n.endsWith('bytes') || n === 'largest_free_block' || n === 'smallest_free_block' ? 'bytes' : RATIOS.has(n) ? 'ratio' : 'count'
    return { metric: n, value: stats[n]!, unit }
  })
}

const f = (id: string, severity: Finding['severity'], title: string, explanation: string, recommendation: string, evidence: Evidence[]): Finding =>
  ({ id, severity, title, explanation, recommendation, evidence })

export function diagnoseHeap(stats: Stats, blocks: BlockLike[], heapValid: boolean | null = null): Diagnostics {
  const F: Finding[] = []
  const hist = holeHistogram(blocks)
  const cap = stats.capacity_bytes!
  if (heapValid === false) {
    F.push(f('HEAP_INVALID', 'critical', 'Heap validator reported corruption',
      "The engine's invariant checker failed, so every other number may be unreliable.",
      'Stop using this heap and reproduce the operation sequence on a fresh simulation.',
      [{ metric: 'heap_valid', value: 'false', unit: 'text' }]))
  }
  if (stats.alloc_attempts === 0 && stats.realloc_attempts === 0 && stats.rejected_requests === 0) {
    F.push(f('NO_ACTIVITY', 'info', 'No allocation activity yet',
      'No allocation has been attempted on this heap, so there is nothing to diagnose.',
      'Allocate and free some blocks, or run a benchmark workload.', ev(stats, 'alloc_attempts')))
    return { findings: F, hole_histogram: hist, rules_version: '1', note: NOTE }
  }
  const ext = stats.external_fragmentation!, freeBlocks = stats.free_block_count!
  if (freeBlocks >= 2 && ext >= EXT_FRAG_WARN) {
    F.push(f('HIGH_EXTERNAL_FRAGMENTATION', ext >= EXT_FRAG_CRIT ? 'critical' : 'warning', 'Free memory is split into many pieces',
      'External fragmentation is 1 − largest free block ÷ total free memory. A high value means most free bytes are ' +
      'not in the largest hole, so a large request can fail even though enough bytes are free in total.',
      'Free adjacent blocks so they coalesce, allocate similar-sized blocks together, or replay this workload ' +
      'against every strategy in the Benchmark Lab to see whether placement changes the result.',
      ev(stats, 'external_fragmentation', 'free_bytes', 'largest_free_block', 'free_block_count')))
  }
  if (stats.alloc_fail_fragmented! > 0) {
    F.push(f('FRAGMENTATION_FAILURES', 'critical', 'Allocations failed because of fragmentation',
      'These requests were smaller than the total free memory at the time, yet no single free block was large enough ' +
      '(classified OOM_FRAGMENTED by the engine).',
      'Reduce fragmentation (see the hole histogram), or allocate large blocks before small ones.',
      ev(stats, 'alloc_fail_fragmented', 'alloc_failures', 'free_bytes', 'largest_free_block')))
  }
  if (stats.alloc_fail_capacity! > 0) {
    F.push(f('CAPACITY_FAILURES', 'warning', 'Allocations failed because the heap was too small',
      'These requests were larger than the total free memory at the time (classified OOM_CAPACITY): not a fragmentation problem.',
      'Use a larger heap, free unused blocks sooner, or request less memory.',
      ev(stats, 'alloc_fail_capacity', 'alloc_failures', 'free_bytes', 'capacity_bytes')))
  }
  if (stats.active_allocations! > 0 && stats.internal_fragmentation_ratio! >= INT_FRAG_WARN) {
    F.push(f('HIGH_INTERNAL_FRAGMENTATION', 'warning', 'Much allocated capacity is unused slack',
      'Requests are rounded up to the 16-byte alignment (and to the minimum block size), so a block can hold more bytes than ' +
      'were requested. Internal fragmentation is that slack divided by allocated capacity.',
      'Prefer request sizes that are multiples of 16 bytes, or batch tiny requests into larger blocks.',
      ev(stats, 'internal_fragmentation_ratio', 'internal_fragmentation_bytes', 'allocated_capacity_bytes', 'requested_bytes')))
  }
  if (cap && stats.metadata_bytes! / cap >= METADATA_WARN) {
    F.push(f('HIGH_METADATA_OVERHEAD', 'warning', 'Block headers take a large share of the heap',
      'Each block carries a fixed-size header inside the arena, so many small blocks spend a large fraction of the heap on ' +
      'metadata instead of data.',
      'Allocate fewer, larger blocks, or pool small objects.',
      ev(stats, 'metadata_bytes', 'capacity_bytes', 'block_count', 'header_bytes_per_block')))
  }
  if (freeBlocks >= MANY_HOLES) {
    const med = Math.trunc(median(blocks.filter((b) => b.status === 'free').map((b) => b.payload_capacity)))
    if (med <= SMALL_HOLE_BYTES) {
      F.push(f('MANY_SMALL_HOLES', 'warning', 'Many small free holes',
        'The free list is long and its typical hole is small, so searches walk many blocks and only small requests can be placed.',
        'Free neighbouring blocks to merge holes, or avoid interleaving short-lived and long-lived small blocks.',
        [...ev(stats, 'free_block_count'), { metric: 'median_hole_bytes', value: med, unit: 'bytes' }, ...ev(stats, 'largest_free_block')]))
    }
  }
  if (cap && 1 - stats.free_bytes! / cap >= UTILIZATION_WARN) {
    F.push(f('HIGH_UTILIZATION', 'warning', 'The heap is nearly full',
      'Almost no free payload is left (headers and allocated blocks use the rest), so further requests are likely to fail.',
      'Free unused blocks or increase the heap capacity.',
      ev(stats, 'free_bytes', 'capacity_bytes', 'allocated_capacity_bytes', 'metadata_bytes')))
  }
  if (stats.search_events! >= MIN_SEARCHES_FOR_COST && stats.avg_blocks_searched! >= SEARCH_COST_WARN) {
    F.push(f('HIGH_SEARCH_COST', 'info', 'Allocation searches examine many free blocks',
      'The free list is walked linearly, so cost grows with the number of free blocks (and failed searches walk all of them). ' +
      'Strategies trade search cost against fragmentation differently.',
      'Reduce the number of holes, or compare strategies on this workload in the Benchmark Lab.',
      ev(stats, 'avg_blocks_searched', 'blocks_searched_max', 'search_events', 'free_block_count')))
  }
  if (stats.realloc_successes! >= MIN_REALLOCS && stats.realloc_moved! / stats.realloc_successes! >= REALLOC_MOVE_SHARE) {
    F.push(f('REALLOC_MOVES', 'info', 'Most reallocations had to move the block',
      'A realloc that cannot grow in place allocates a new block, copies the data and frees the old one, which costs more than resizing in place.',
      'Over-allocate buffers that are expected to grow, or grow them in larger steps.',
      ev(stats, 'realloc_moved', 'realloc_in_place', 'realloc_successes')))
  }
  if (stats.free_errors! > 0) {
    F.push(f('INVALID_FREES', 'warning', 'Invalid free operations were detected',
      'Frees of unknown allocation ids, double frees or use-after-free were rejected by the engine (the heap was not changed).',
      'Track ownership: free each allocation exactly once and never reuse an id after freeing it.',
      ev(stats, 'free_errors', 'free_successes')))
  }
  if (stats.rejected_requests! > 0) {
    F.push(f('REJECTED_REQUESTS', 'info', 'Some requests were rejected before reaching the allocator',
      'Zero-size requests and sizes that overflow 64-bit arithmetic after alignment are rejected by design.',
      'Validate request sizes before calling the allocator.', ev(stats, 'rejected_requests')))
  }
  if (!F.some((x) => x.severity !== 'info')) {
    F.push(f('HEALTHY', 'info', 'No problems found by the rules',
      'None of the fragmentation, failure, overhead or utilisation rules fired for this heap state. This says nothing about other workloads.',
      'Keep an eye on the trend charts as the workload changes.',
      ev(stats, 'external_fragmentation', 'internal_fragmentation_ratio', 'memory_utilization')))
  }
  return { findings: sortFindings(F), hole_histogram: hist, rules_version: '1', note: NOTE }
}

// ------------------------------------------------------------------ benchmark rules (benchmark_rules.py)
const FRAG_SPREAD = 0.15, SEARCH_RATIO = 3.0, NOISY_SPREAD = 0.20

export function diagnoseBenchmark(run: BenchmarkRun): Diagnostics {
  const results = run.results
  const per = (metric: string, unit: Unit): Evidence[] =>
    results.map((r) => ({ metric: `${r.strategy}.${metric}`, value: (r.metrics as Record<string, number>)[metric]!, unit }))
  const F: Finding[] = []
  const done = (): Diagnostics => ({ findings: sortFindings(F), hole_histogram: [], rules_version: '1', note: NOTE })
  if (results.length < 2) {
    F.push(f('BENCH_SINGLE_STRATEGY', 'info', 'Only one strategy was run', 'There is nothing to compare.', 'Run at least two strategies.', []))
    return done()
  }
  const bad = results.filter((r) => !r.heap_valid || !r.deterministic_consistent).map((r) => r.strategy)
  if (bad.length) {
    F.push(f('BENCH_INVALID', 'critical', 'Benchmark integrity check failed',
      'A final heap failed validation or deterministic metrics differed between repetitions, so this run is unreliable.',
      'Discard this run and report it as a bug with the seed and configuration.',
      [{ metric: 'strategies_failing_checks', value: bad.join(', '), unit: 'text' }]))
  }
  const fails = results.map((r) => r.metrics.alloc_failures)
  if (new Set(fails).size > 1) {
    F.push(f('BENCH_FAILURES_DIFFER', 'warning', 'Strategies failed different numbers of allocations',
      'A strategy that fails more also executes fewer follow-up operations, so latency, throughput and fragmentation were not ' +
      'measured over identical work.',
      'Compare failure counts first; treat timing differences as secondary for this run.', per('alloc_failures', 'count')))
  } else if (Math.max(...fails) > 0) {
    F.push(f('BENCH_SAME_FAILURES', 'info', 'Every strategy failed the same number of allocations',
      'Identical failure counts are consistent with demand that exceeds what the heap can hold regardless of placement.',
      'Increase the heap capacity or reduce the demand to see placement differences.', per('alloc_failures', 'count')))
  }
  const ext = results.map((r) => r.metrics.external_fragmentation)
  if (Math.max(...ext) - Math.min(...ext) >= FRAG_SPREAD) {
    F.push(f('BENCH_FRAGMENTATION_SPREAD', 'info', 'Final external fragmentation differs between strategies',
      'The same requests left holes of different shapes depending on the placement rule. This applies to this workload and seed only.',
      'Repeat with other seeds before generalising.', per('external_fragmentation', 'ratio')))
  }
  const avg = results.map((r) => r.metrics.avg_blocks_searched)
  if (Math.min(...avg) > 0 && Math.max(...avg) / Math.min(...avg) >= SEARCH_RATIO) {
    F.push(f('BENCH_SEARCH_COST_SPREAD', 'info', 'Search cost differs strongly between strategies',
      'Average free blocks examined per search differs by a large factor. This count is deterministic and not affected by timer noise.',
      'Use this deterministic number when timing is noisy.', per('avg_blocks_searched', 'count')))
  }
  const spreads = results.map((r) => { const t = r.timing.ops_per_second; return t.median ? (t.max - t.min) / t.median : 0 })
  if (Math.max(...spreads) > NOISY_SPREAD) {
    F.push(f('BENCH_TIMING_NOISY', 'info', 'Timing varied a lot between repetitions',
      'Throughput differed by more than 20% between repetitions of the same strategy, so timing rankings are unreliable.',
      'Increase repetitions or the operation count, and close other programs.',
      results.map((r, i) => ({ metric: `${r.strategy}.ops_per_second_spread`, value: Number(spreads[i]!.toFixed(4)), unit: 'ratio' }))))
  }
  if (!F.some((x) => x.severity !== 'info')) {
    F.push(f('BENCH_NO_MAJOR_DIFFERENCE', 'info', 'No major difference flagged by the rules',
      'No rule found a failure-count difference or integrity problem in this run.', 'Try other workloads or seeds.', per('alloc_failures', 'count')))
  }
  return done()
}

// ------------------------------------------------------------------ offline narrative (providers.py OfflineProvider)
export const OFFLINE_LABEL = 'Offline deterministic narrative (no AI model)'

function fmt(e: Evidence): string {
  const v = e.value
  if (typeof v === 'string') return v
  if (e.unit === 'ratio') return `${(v * 100).toFixed(1)}%`
  if (e.unit === 'bytes') return `${Math.trunc(v).toLocaleString('en-US')} B`
  if (!Number.isInteger(v)) return v.toFixed(2)
  return v.toLocaleString('en-US')
}

export function offlineNarrative(kind: 'simulation' | 'benchmark', findings: Finding[]): Narrative {
  const sev = (s: string) => findings.filter((x) => x.severity === s).length
  const what = kind === 'simulation' ? 'heap' : 'benchmark run'
  const summary = sev('critical') || sev('warning')
    ? `The rules found ${sev('critical')} critical and ${sev('warning')} warning finding(s) for this ${what}. Each is listed with the measured values it is based on.`
    : `The rules raised no warnings for this ${what}; only informational notes follow.`
  const suggestions: string[] = []
  for (const x of findings) if (x.severity !== 'info' && !suggestions.includes(x.recommendation)) suggestions.push(x.recommendation)
  return {
    provider_requested: 'offline', provider_used: 'offline', label: OFFLINE_LABEL, status: 'ok', fallback_reason: null, grounding_checked: false,
    analysis: {
      summary,
      finding_notes: findings.slice(0, 20).map((x) => ({ finding_id: x.id,
        explanation: `${x.explanation} Measured: ` + x.evidence.slice(0, 4).map((e) => `${e.metric} = ${fmt(e)}`).join('; ') + '.' })),
      suggestions: suggestions.slice(0, 6),
      limitations: 'Findings are threshold heuristics over one heap state or one workload and seed; they are not proof of a defect.',
    },
  }
}
