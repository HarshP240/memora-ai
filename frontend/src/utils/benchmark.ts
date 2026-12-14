import type { BenchmarkResult, BenchmarkRun } from '@/services/api'

/** Strategy colours are only a secondary channel: every chart also names strategies on an axis or legend,
 *  and trend lines use distinct dash patterns. */
export const STRATEGY_STYLE: Record<string, { color: string; dash: string }> = {
  first_fit: { color: 'var(--primary)', dash: '' },
  best_fit: { color: 'var(--cyan)', dash: '6 3' },
  worst_fit: { color: 'var(--warning)', dash: '2 3' },
  next_fit: { color: '#a78bfa', dash: '10 3 2 3' },
}

export interface WorkloadForm {
  workload: string
  seed: string
  repetitions: string
  capacity: string
  num_ops: string
  min_size: string
  max_size: string
  p_alloc: string
  p_free: string
  p_realloc: string
}

/** Mirrors the server's rules so the user sees the problem before submitting. The server stays authoritative. */
export function validateForm(f: WorkloadForm, strategies: string[], limits = { maxOps: 200_000, maxReps: 10, maxCapacity: 64 * 1024 * 1024 }): Record<string, string> {
  const e: Record<string, string> = {}
  const num = (k: keyof WorkloadForm) => (f[k].trim() === '' ? NaN : Number(f[k]))
  const intIn = (k: keyof WorkloadForm, lo: number, hi: number, label: string) => {
    const v = num(k)
    if (!Number.isInteger(v) || v < lo || v > hi) e[k] = `${label} must be a whole number from ${lo.toLocaleString('en-US')} to ${hi.toLocaleString('en-US')}.`
  }
  intIn('seed', 0, 2 ** 53 - 1, 'Seed')
  intIn('repetitions', 1, limits.maxReps, 'Repetitions')
  intIn('num_ops', 100, limits.maxOps, 'Operations')
  intIn('capacity', 4096, limits.maxCapacity, 'Capacity')
  intIn('min_size', 1, 2 ** 31, 'Minimum size')
  intIn('max_size', 1, 2 ** 31, 'Maximum size')
  if (!e.capacity && num('capacity') % 16 !== 0) e.capacity = 'Capacity must be a multiple of 16 (the allocation alignment).'
  if (!e.min_size && !e.max_size && num('min_size') > num('max_size')) e.max_size = 'Maximum size must be at least the minimum size.'
  if (!e.max_size && !e.capacity && num('max_size') > num('capacity')) e.max_size = 'Maximum size cannot exceed the heap capacity.'
  for (const k of ['p_alloc', 'p_free', 'p_realloc'] as const) {
    const v = num(k)
    if (!Number.isFinite(v) || v < 0 || v > 1000) e[k] = 'Weight must be a number from 0 to 1000.'
  }
  if (!e.p_alloc && num('p_alloc') <= 0) e.p_alloc = 'Allocation weight must be above 0, otherwise nothing is allocated.'
  if (strategies.length === 0) e.strategies = 'Choose at least one strategy.'
  return e
}

export const formatNs = (ns: number): string => (ns >= 1000 ? `${(ns / 1000).toFixed(2)} µs` : `${ns.toFixed(0)} ns`)

export const formatRate = (v: number): string =>
  v >= 1e6 ? `${(v / 1e6).toFixed(2)} M/s` : v >= 1e3 ? `${(v / 1e3).toFixed(1)} k/s` : `${v.toFixed(0)}/s`

/** Relative spread (max-min)/median across repetitions; the UI shows it next to every timing number. */
export const spread = (a: { median: number; min: number; max: number }): number => (a.median ? (a.max - a.min) / a.median : 0)

export interface TrendRow { op: number; [strategy: string]: number }

export function trendRows(results: BenchmarkResult[], key: 'external_fragmentation' | 'memory_utilization'): TrendRow[] {
  const byOp = new Map<number, TrendRow>()
  for (const r of results)
    for (const p of r.trend) {
      const row = byOp.get(p.op) ?? { op: p.op }
      row[r.strategy] = +(p[key] * 100).toFixed(2)
      byOp.set(p.op, row)
    }
  return [...byOp.values()].sort((a, b) => a.op - b.op)
}

/** Browser-only build: the measured tick of performance.now() (ns), stored with each run. Undefined for server runs. */
export const timerResolutionNs = (run: BenchmarkRun): number | undefined => (run as BenchmarkRun & { timer_resolution_ns?: number }).timer_resolution_ns

/** True when every allocation latency sample is below one clock tick, i.e. the clock could not measure them at all. */
export const latencyUnresolved = (run: BenchmarkRun): boolean => {
  const tick = timerResolutionNs(run)
  return tick !== undefined && run.results.every((r) => (r.timing.alloc?.p99_ns ?? 0) < tick)
}
