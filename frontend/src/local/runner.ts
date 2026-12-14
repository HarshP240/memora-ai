/**
 * Port of backend/app/benchmarks/runner.py: replays one logical op sequence against every strategy.
 *
 * Per strategy: a trace pass (timing off) that samples the trend charts and validates the final heap, `warmups`
 * discarded timed passes, then `repetitions` timed passes on fresh engines. Deterministic metrics must be
 * identical across repetitions (`deterministic_consistent`).
 *
 * Browser timing caveat (reported, never hidden): inside WebAssembly the engine's monotonic clock is
 * performance.now(), which browsers deliberately coarsen (commonly 5–100 µs). Per-call latency samples are
 * therefore quantised to that resolution; throughput, which sums many calls, is affected far less. The measured
 * resolution is returned as `timer_resolution_ns` and surfaced in the summary caveats.
 */
import { Engine, engineVersion, loadEngine, timerOverheadNs, type StrategyName } from '@/engine/engine'

import { ALLOC, FREE, countOps, generate, sequenceHash, WORKLOADS, type Op } from './workloads'

const TREND_POINTS = 100
export const DETERMINISTIC_FIELDS = [
  'alloc_attempts', 'alloc_successes', 'alloc_failures', 'alloc_fail_capacity', 'alloc_fail_fragmented',
  'free_successes', 'free_errors', 'realloc_attempts', 'realloc_successes', 'realloc_failures',
  'realloc_in_place', 'realloc_moved', 'splits', 'coalesces', 'blocks_searched_total', 'blocks_searched_max',
  'peak_requested_bytes', 'peak_allocated_capacity_bytes', 'peak_active_allocations', 'block_count',
  'free_block_count', 'free_bytes', 'largest_free_block', 'requested_bytes', 'allocated_capacity_bytes',
  'internal_fragmentation_bytes', 'metadata_bytes',
]
export const FLOAT_DETERMINISTIC = ['external_fragmentation', 'internal_fragmentation_ratio', 'memory_utilization',
  'avg_blocks_searched', 'allocation_success_rate']

export interface BenchConfig {
  workload: string; seed: number; repetitions: number; warmups: number; strategies: StrategyName[]
  capacity: number; num_ops: number; min_size: number; max_size: number; p_alloc: number; p_free: number; p_realloc: number
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

/** Smallest non-zero step of performance.now() observed in a short busy loop (ns). */
export function timerResolutionNs(): number {
  let best = Infinity
  for (let i = 0; i < 50; i++) {
    const a = performance.now()
    let b = performance.now()
    while (b === a) b = performance.now()
    best = Math.min(best, b - a)
  }
  return Math.round(best * 1e6)
}

function replay(engine: Engine, ops: Op[], nSlots: number, trendEvery = 0): [number, Record<string, number>[]] {
  const ids = new Array<number>(nSlots).fill(0)
  let skipped = 0
  const trend: Record<string, number>[] = []
  for (let i = 0; i < ops.length; i++) {
    const [kind, slot, size] = ops[i]!
    if (kind === ALLOC) ids[slot] = engine.malloc(size)[1] // id stays 0 on failure
    else if (ids[slot] === 0) skipped += 1
    else if (kind === FREE) { engine.free(ids[slot]!); ids[slot] = 0 }
    else engine.realloc(ids[slot]!, size) // failure keeps the old block
    if (trendEvery && (i + 1) % trendEvery === 0) {
      const s = engine.stats()
      trend.push({ op: i + 1, external_fragmentation: s.external_fragmentation!, memory_utilization: s.memory_utilization!,
        free_block_count: s.free_block_count!, alloc_failures: s.alloc_failures! })
    }
  }
  return [skipped, trend]
}

const agg = (v: number[]) => ({ median: median(v), min: Math.min(...v), max: Math.max(...v) })

export async function runBenchmark(cfg: BenchConfig) {
  await loadEngine()
  const spec = { ...WORKLOADS[cfg.workload]!, capacity: cfg.capacity, num_ops: cfg.num_ops, min_size: cfg.min_size,
    max_size: cfg.max_size, p_alloc: cfg.p_alloc, p_free: cfg.p_free, p_realloc: cfg.p_realloc }
  const ops = generate(spec, cfg.seed)
  const counts = countOps(ops)
  const trendEvery = Math.max(Math.floor(ops.length / TREND_POINTS), 1)
  const results = []
  for (const strategy of cfg.strategies) {
    let e = new Engine(spec.capacity, strategy, false) // 1. trace pass (also validates the final heap)
    const [skipped, trend] = replay(e, ops, counts.slots, trendEvery)
    const [valid, msg] = e.validate()
    e.close()
    const detRows = new Set<string>()
    const reps: { stats: Record<string, number>; lat: Record<string, Record<string, number>> }[] = []
    for (let rep = 0; rep < cfg.warmups + cfg.repetitions; rep++) { // 2/3. warm-ups and timed repetitions
      e = new Engine(spec.capacity, strategy, true)
      const [skippedRep] = replay(e, ops, counts.slots)
      if (rep >= cfg.warmups) {
        const st = e.stats()
        const lat = { alloc: e.latency('alloc'), free: e.latency('free'), realloc: e.latency('realloc') }
        detRows.add(JSON.stringify([...DETERMINISTIC_FIELDS.map((f) => st[f]),
          ...FLOAT_DETERMINISTIC.map((f) => Number(st[f]!.toFixed(12))), skippedRep]))
        reps.push({ stats: st, lat })
      }
      e.close()
    }
    const st = reps[reps.length - 1]!.stats
    const timing: Record<string, unknown> = { ops_per_second: agg(reps.map((r) => r.stats.ops_per_second!)) }
    for (const kind of ['alloc', 'free', 'realloc']) {
      const rows = reps.map((r) => r.lat[kind]!).filter((l) => l.count! > 0)
      timing[kind] = rows.length ? {
        count: rows[rows.length - 1]!.count,
        ...Object.fromEntries(['min_ns', 'median_ns', 'p95_ns', 'p99_ns', 'max_ns', 'mean_ns'].map((f) => [f, median(rows.map((x) => x[f]!))])),
      } : null
    }
    timing.ops_per_second_reps = reps.map((r) => r.stats.ops_per_second!)
    results.push({
      strategy, heap_valid: valid, heap_message: msg, deterministic_consistent: detRows.size === 1, skipped,
      metrics: Object.fromEntries([...DETERMINISTIC_FIELDS, ...FLOAT_DETERMINISTIC].map((f) => [f, st[f]!])),
      timing, trend,
    })
  }
  return {
    engine_version: engineVersion(),
    sequence_hash: await sequenceHash(ops),
    op_counts: { alloc: counts.alloc, free: counts.free, realloc: counts.realloc, total: ops.length,
      peak_logical_live_bytes: counts.peak_logical_live_bytes },
    timer_overhead_ns: timerOverheadNs(),
    timer_resolution_ns: timerResolutionNs(),
    results,
  }
}

export type BenchOutput = Awaited<ReturnType<typeof runBenchmark>>
