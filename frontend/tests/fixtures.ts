import type { Block, HeapStats, Snapshot } from '@/utils/heap'

export const HDR = 48

export function stats(over: Partial<HeapStats> = {}): HeapStats {
  const base: Record<string, number> = {}
  for (const k of ['capacity_bytes', 'header_bytes_per_block', 'metadata_bytes', 'allocated_capacity_bytes', 'requested_bytes', 'free_bytes',
    'internal_fragmentation_bytes', 'active_allocations', 'block_count', 'free_block_count', 'largest_free_block', 'smallest_free_block',
    'peak_requested_bytes', 'peak_allocated_capacity_bytes', 'peak_active_allocations', 'op_seq', 'alloc_attempts', 'alloc_successes',
    'alloc_failures', 'alloc_fail_capacity', 'alloc_fail_fragmented', 'rejected_requests', 'free_successes', 'free_errors', 'realloc_attempts',
    'realloc_successes', 'realloc_failures', 'realloc_in_place', 'realloc_moved', 'splits', 'coalesces', 'search_events',
    'blocks_searched_total', 'blocks_searched_max', 'total_requested_ever', 'total_time_ns', 'timed_calls', 'avg_allocation_size',
    'avg_live_allocation_size', 'avg_blocks_searched', 'allocation_success_rate', 'external_fragmentation', 'internal_fragmentation_ratio',
    'memory_utilization', 'ops_per_second']) base[k] = 0
  return { ...base, header_bytes_per_block: HDR, allocation_success_rate: 1, ...over } as unknown as HeapStats
}

const used = (id: number, header: number, req: number, cap: number, op = id): Block => ({
  header_offset: header, payload_offset: header + HDR, payload_capacity: cap, requested: req, alloc_id: id,
  created_op: op, internal_fragmentation: cap - req, status: 'allocated',
})
const free = (header: number, cap: number): Block => ({
  header_offset: header, payload_offset: header + HDR, payload_capacity: cap, requested: 0, alloc_id: 0, created_op: 0,
  internal_fragmentation: 0, status: 'free',
})

/** 1024-byte heap: #1 (100→112) | free 112 | #3 (100→112) | free tail. Hand-computed, tiles exactly. */
export function snapshot(): Snapshot {
  const blocks = [used(1, 0, 100, 112), free(160, 112), used(3, 320, 100, 112), free(480, 496)]
  return {
    capacity_bytes: 1024, header_bytes_per_block: HDR, blocks,
    stats: stats({
      capacity_bytes: 1024, requested_bytes: 200, allocated_capacity_bytes: 224, free_bytes: 608, metadata_bytes: 192,
      internal_fragmentation_bytes: 24, active_allocations: 2, block_count: 4, free_block_count: 2, largest_free_block: 496,
      smallest_free_block: 112, external_fragmentation: 1 - 496 / 608, internal_fragmentation_ratio: 24 / 224,
      memory_utilization: 200 / 1024, alloc_attempts: 3, alloc_successes: 3, search_events: 3, avg_blocks_searched: 1,
    }),
  }
}

// ---------------------------------------------------------------- benchmark fixtures (hand-written, not measured)
import type { BenchmarkRun, Workload } from '@/services/api'

export const WORKLOADS: Workload[] = [
  { key: 'random_alloc_free', name: 'Random alloc/free', description: 'Uniformly random sizes and lifetimes.', mode: 'mix', size_dist: 'uniform', free_policy: 'random',
    capacity: 1048576, num_ops: 50000, min_size: 16, max_size: 4096, p_alloc: 50, p_free: 50, p_realloc: 0, target_fill: 0.6, long_fraction: 0 },
  { key: 'limited_memory', name: 'Limited memory', description: 'Demand near capacity.', mode: 'mix', size_dist: 'bimodal', free_policy: 'random',
    capacity: 262144, num_ops: 50000, min_size: 16, max_size: 16384, p_alloc: 55, p_free: 45, p_realloc: 0, target_fill: 1, long_fraction: 0 },
]

const lat = (p50: number) => ({ count: 100, min_ns: 20, median_ns: p50, p95_ns: p50 * 3, p99_ns: p50 * 5, max_ns: p50 * 9, mean_ns: p50 * 1.2 })

export function benchResult(strategy: string, o: { fails?: number; ops?: number; ext?: number } = {}): BenchmarkRun['results'][number] {
  const m = stats({ alloc_failures: o.fails ?? 0, alloc_fail_capacity: 0, alloc_fail_fragmented: o.fails ?? 0, external_fragmentation: o.ext ?? 0.25,
    avg_blocks_searched: 7.5, memory_utilization: 0.5, splits: 10, coalesces: 4 }) as unknown as BenchmarkRun['results'][number]['metrics']
  return {
    strategy, skipped: o.fails ?? 0, heap_valid: true, deterministic_consistent: true, metrics: m,
    timing: { ops_per_second: { median: o.ops ?? 2_000_000, min: (o.ops ?? 2_000_000) * 0.97, max: (o.ops ?? 2_000_000) * 1.03 },
      ops_per_second_reps: [o.ops ?? 2_000_000], alloc: lat(100), free: lat(80), realloc: null },
    trend: [{ op: 10, external_fragmentation: 0.1, memory_utilization: 0.3, free_block_count: 2, alloc_failures: 0 },
      { op: 20, external_fragmentation: o.ext ?? 0.25, memory_utilization: 0.5, free_block_count: 3, alloc_failures: o.fails ?? 0 }],
  }
}

export function benchRun(over: Partial<BenchmarkRun> = {}): BenchmarkRun {
  return {
    id: 'run1', workload: 'random_alloc_free', status: 'completed', error: null, seed: 1, repetitions: 5, warmups: 1,
    strategies: ['first_fit', 'best_fit'],
    config: { capacity: 1048576, num_ops: 50000, min_size: 16, max_size: 4096, p_alloc: 50, p_free: 50, p_realloc: 0 },
    created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:01Z', finished_at: '2026-01-01T00:00:05Z',
    sequence_hash: 'ab'.repeat(32), op_counts: { alloc: 25000, free: 25000, realloc: 0, total: 50000, peak_logical_live_bytes: 600000 },
    engine_version: '0.1.0', timer_overhead_ns: 21,
    results: [benchResult('first_fit', { ext: 0.2 }), benchResult('best_fit', { ext: 0.3 })],
    summary: {
      comparable: true, notes: ['No single strategy leads on every metric in this run: the leaders differ per metric.'],
      caveats: ['Single workload (random_alloc_free) with a single seed (1); another workload or seed can rank the strategies differently.'],
      observations: [
        { metric: 'external_fragmentation', label: 'External fragmentation (final)', better: 'lower', values: { first_fit: 0.2, best_fit: 0.3 }, leaders: ['first_fit'], significance: 'clear', max_spread: null },
        { metric: 'ops_per_second', label: 'Throughput (engine-timed ops/s)', better: 'higher', values: { first_fit: 2_000_000, best_fit: 2_010_000 }, leaders: [], significance: 'within_noise', max_spread: 0.06 },
      ],
    },
    ...over,
  }
}

// ---------------------------------------------------------------- diagnostics / AI fixtures (hand-written, not measured)
import type { AnalysisOut, Diagnostics, Narrative } from '@/services/api'

export const DIAG: Diagnostics = {
  rules_version: '1', note: 'Computed by deterministic rules from measured engine data; no AI involved.',
  findings: [
    { id: 'FRAGMENTATION_FAILURES', severity: 'critical', title: 'Allocations failed because of fragmentation', explanation: 'These requests were smaller than the total free memory.',
      recommendation: 'Reduce fragmentation.', evidence: [{ metric: 'alloc_fail_fragmented', value: 1, unit: 'count' }, { metric: 'free_bytes', value: 2992, unit: 'bytes' }, { metric: 'largest_free_block', value: 144, unit: 'bytes' }] },
    { id: 'HIGH_EXTERNAL_FRAGMENTATION', severity: 'warning', title: 'Free memory is split into many pieces', explanation: 'External fragmentation is high.',
      recommendation: 'Free adjacent blocks.', evidence: [{ metric: 'external_fragmentation', value: 0.898, unit: 'ratio' }] },
    { id: 'HEALTHY_NOT', severity: 'info', title: 'An info finding', explanation: 'Just so you know.', recommendation: 'Nothing.', evidence: [] },
  ],
  hole_histogram: [{ label: '≤ 64 B', min_bytes: 0, max_bytes: 64, count: 0, total_bytes: 0 }, { label: '65–256 B', min_bytes: 65, max_bytes: 256, count: 25, total_bytes: 2800 }],
}

export const narrative = (over: Partial<Narrative> = {}): Narrative => ({
  provider_requested: 'offline', provider_used: 'offline', label: 'Offline deterministic narrative (no AI model)', status: 'ok', fallback_reason: null, grounding_checked: false,
  analysis: { summary: 'The rules found 1 critical and 1 warning finding(s) for this heap.', finding_notes: [{ finding_id: 'FRAGMENTATION_FAILURES', explanation: 'Measured: free_bytes = 2,992 B.' }],
    suggestions: ['Reduce fragmentation.'], limitations: 'Findings are threshold heuristics.' }, ...over,
})

export const analysisOut = (n: Narrative = narrative()): AnalysisOut => ({ diagnostics: DIAG, narrative: n })
