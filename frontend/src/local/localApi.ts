/**
 * The browser-only backend: implements the same `api` surface as the HTTP client (src/services/api.ts), but runs
 * the WebAssembly engine inside the page and persists to localStorage. Used when the app is built with
 * VITE_MEMORA_MODE=browser (the static, hostable demo). No server, no account, no data leaves the browser.
 *
 * It keeps the backend's architecture so the same interview talking points hold:
 *   * the append-only operation log is the source of truth; engines are rebuilt by replaying it after a reload,
 *     and every replayed op is checked against the logged result (determinism check → `replay_divergence`);
 *   * live engines are cached with LRU eviction (wasm memory is bounded);
 *   * benchmarks run one at a time in a Web Worker so timing is not disturbed and the UI stays responsive;
 *   * errors use the same codes/HTTP-like statuses as the API envelope, so the UI handles both builds identically.
 * What it deliberately does NOT have: process isolation (a wasm trap cannot corrupt the page, it throws), a
 * database, or any AI provider other than the offline narrative (an API key can never be put in a static page).
 */
import { Engine, engineVersion, loadEngine, STATUS_NAMES, type StrategyName } from '@/engine/engine'
import type {
  AIStatus, AnalysisOut, BenchmarkCreate, BenchmarkRun, BenchmarkRunSummary, Diagnostics, Health, LearnExample, LearnRun,
  OperationItem, OperationList, OperationResult, ReplayOut, ServerSettings, Simulation, SimulationDiagnostics, Snapshot, Strategy,
  Workload, WorkloadPreview,
} from '@/services/api'
import { ApiError } from '@/services/errors'

import { diagnoseBenchmark, diagnoseHeap, OFFLINE_LABEL, offlineNarrative } from './diagnostics'
import { catalog, exampleById, runExample } from './learn'
import { runBenchmark, type BenchConfig, type BenchOutput } from './runner'
import { summarize } from './summary'
import { generate, KIND_NAMES, sequenceHash, WORKLOADS } from './workloads'

// ------------------------------------------------------------------ limits (smaller than the server: one browser tab)
export const LIMITS = {
  max_heap_bytes: 16 * 1024 * 1024,
  max_ops_per_simulation: 10_000,   // the op log lives in localStorage (~5 MB per site)
  max_repeat: 100,
  max_live_engines: 8,
  max_benchmark_ops: 200_000,
  max_benchmark_repetitions: 10,
}
const STRATEGY_VALUES = ['first_fit', 'best_fit', 'worst_fit', 'next_fit']
const MAX_SEED = 2 ** 53 - 1
const MESSAGES: Record<string, string> = {
  ok: 'Operation succeeded.',
  zero_size: 'Zero-size requests are rejected by design.',
  overflow: 'The requested size overflows 64-bit arithmetic after alignment.',
  oom_capacity: 'Out of memory: the request is larger than the total free memory.',
  oom_fragmented: 'Out of memory: enough total free memory exists, but no single free block is large enough (external fragmentation).',
  invalid_id: 'No allocation with this id was ever issued by this simulation.',
  double_free: 'Double free: this allocation was already freed.',
  use_after_free: 'Use after free: this allocation was already freed.',
}

const notFound = (m: string) => new ApiError(404, 'not_found', m)
const invalid = (m: string) => new ApiError(422, 'invalid_request', m)
const limit = (m: string) => new ApiError(429, 'limit_exceeded', m)
const conflict = (m: string) => new ApiError(409, 'conflict', m)

// ------------------------------------------------------------------ persistence
const KEY = 'memora.local.v1'
type LoggedOp = Omit<OperationItem, 'created_at'> & { created_at: string }
type StoredRun = BenchmarkRun & { timer_resolution_ns?: number }

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${KEY}.${key}`)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(`${KEY}.${key}`, JSON.stringify(value))
  } catch {
    throw new ApiError(507, 'storage_full', "This browser's storage for the site is full. Delete old simulations or benchmark runs and try again.")
  }
}
const remove = (key: string) => localStorage.removeItem(`${KEY}.${key}`)
const now = () => new Date().toISOString()
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`).replace(/-/g, '')

const loadSims = () => read<Simulation[]>('sims', [])
const saveSims = (s: Simulation[]) => write('sims', s)
const loadOps = (id: string) => read<LoggedOp[]>(`ops.${id}`, [])
const loadRuns = () => read<StoredRun[]>('bench', [])
const saveRuns = (r: StoredRun[]) => write('bench', r)

// ------------------------------------------------------------------ live engines (LRU cache over the op log)
const engines = new Map<string, Engine>()

function applyOp(e: Engine, op: LoggedOp): { rc: number; allocId: number } {
  switch (op.kind) {
    case 'malloc': { const [rc, id] = e.malloc(op.size!); return { rc, allocId: id } }
    case 'calloc': { const [rc, id] = e.calloc(op.count!, op.size!); return { rc, allocId: id } }
    case 'realloc': return { rc: e.realloc(op.target_id!, op.size!), allocId: op.target_id! }
    case 'free': return { rc: e.free(op.target_id!), allocId: op.target_id! }
    case 'reset': return { rc: e.reset(), allocId: 0 }
    case 'set_strategy': return { rc: e.setStrategy(op.strategy as StrategyName), allocId: 0 }
    default: throw new Error(`unknown op ${op.kind}`)
  }
}

/** Rebuild a heap from its log, verifying that every op reproduces what was logged. */
function replayInto(ops: LoggedOp[], upto?: number): Engine {
  let e: Engine | null = null
  try {
    for (const op of ops) {
      if (upto !== undefined && op.seq > upto) break
      if (op.kind === 'init') {
        e?.close()
        e = new Engine(op.size!, op.strategy as StrategyName)
        continue
      }
      if (!e) throw new Error('log does not start with init')
      const { rc, allocId } = applyOp(e, op)
      const status = STATUS_NAMES[rc] ?? String(rc)
      let mismatch = status !== op.result_status
      if (op.kind === 'malloc' || op.kind === 'calloc') mismatch ||= allocId !== (op.result_id ?? 0)
      if (op.engine_op != null) mismatch ||= e.stats().op_seq !== op.engine_op
      if (mismatch) {
        throw new ApiError(500, 'replay_divergence', `Replay of operation #${op.seq} (${op.kind}) diverged from the log: logged ` +
          `status=${op.result_status} id=${op.result_id}, replayed status=${status} id=${allocId}`)
      }
    }
    if (!e) throw new Error('empty log')
    return e
  } catch (err) {
    e?.close()
    throw err
  }
}

function engineFor(sim: Simulation): Engine {
  const hit = engines.get(sim.id)
  if (hit) {
    engines.delete(sim.id)
    engines.set(sim.id, hit) // move to most-recently-used
    return hit
  }
  while (engines.size >= LIMITS.max_live_engines) { // evict least-recently-used; it is rebuilt from the log on demand
    const [oldId, old] = engines.entries().next().value as [string, Engine]
    old.close()
    engines.delete(oldId)
  }
  const e = replayInto(loadOps(sim.id))
  engines.set(sim.id, e)
  return e
}

function dropEngine(id: string): void {
  engines.get(id)?.close()
  engines.delete(id)
}

// ------------------------------------------------------------------ simulations
function getSim(id: string): Simulation {
  const s = loadSims().find((x) => x.id === id)
  if (!s) throw notFound(`Simulation '${id}' not found`)
  return s
}

function saveSim(sim: Simulation): void {
  saveSims(loadSims().map((s) => (s.id === sim.id ? sim : s)))
}

function checkStrategy(s: string): StrategyName {
  if (!STRATEGY_VALUES.includes(s)) throw invalid(`strategy must be one of ${STRATEGY_VALUES.join(', ')}`)
  return s as StrategyName
}

function checkCapacity(c: number): void {
  if (!Number.isSafeInteger(c) || c < 64) throw invalid('capacity_bytes must be an integer ≥ 64')
  if (c % 16) throw invalid('capacity_bytes must be a multiple of 16 (the allocation alignment)')
  if (c > LIMITS.max_heap_bytes) throw limit(`capacity_bytes ${c} exceeds the browser limit of ${LIMITS.max_heap_bytes}`)
}

const checkSize = (n: number, what: string) => {
  if (!Number.isSafeInteger(n) || n < 1) throw invalid(`${what} must be a positive integer`)
}

/** Run ops against the live engine and append them to the log atomically: if saving fails, the engine is
 *  discarded so it is rebuilt from the (unchanged) log next time — the same rule as the server. */
function runOps(sim: Simulation, reqs: Omit<LoggedOp, 'seq' | 'result_status' | 'result_id' | 'engine_op' | 'call_ns' | 'created_at'>[]): OperationResult[] {
  if (sim.op_count + reqs.length > LIMITS.max_ops_per_simulation) {
    throw limit(`Simulation would exceed the browser limit of ${LIMITS.max_ops_per_simulation} logged operations`)
  }
  const e = engineFor(sim)
  const ops = loadOps(sim.id)
  const out: OperationResult[] = []
  for (const req of reqs) {
    const full = { ...req, seq: 0, result_status: '', result_id: null, engine_op: null, call_ns: null, created_at: now() } as LoggedOp
    const { rc, allocId } = applyOp(e, full)
    const status = STATUS_NAMES[rc] ?? String(rc)
    const stats = e.stats()
    const seq = sim.op_count + 1
    const isAlloc = req.kind === 'malloc' || req.kind === 'calloc'
    // call_ns stays null: the browser clock is too coarse (often 100 µs) to time a single call honestly.
    ops.push({ ...full, seq, result_status: status, result_id: isAlloc ? allocId : null, engine_op: stats.op_seq! })
    sim.op_count = seq
    out.push({ seq, kind: req.kind, ok: rc === 0, status, message: MESSAGES[status] ?? status,
      allocation_id: isAlloc && rc === 0 ? allocId : (req.target_id ?? null), engine_op: stats.op_seq!, call_ns: null,
      stats: stats as OperationResult['stats'] })
  }
  sim.updated_at = now()
  try {
    write(`ops.${sim.id}`, ops)
    saveSim(sim)
  } catch (err) {
    dropEngine(sim.id)
    throw err
  }
  return out
}

function snapshotOf(e: Engine): Snapshot {
  const st = e.stats()
  return { capacity_bytes: st.capacity_bytes!, header_bytes_per_block: st.header_bytes_per_block!, blocks: e.snapshot(), stats: st as Snapshot['stats'] }
}

// ------------------------------------------------------------------ benchmarks
const OVERRIDABLE = ['capacity', 'num_ops', 'min_size', 'max_size', 'p_alloc', 'p_free', 'p_realloc'] as const
let queue: Promise<void> = Promise.resolve()
let recovered = false

/** A reload kills a running benchmark; mark leftovers failed so the UI never polls forever (server: recover_interrupted). */
function recoverInterrupted(): void {
  if (recovered) return
  recovered = true
  const runs = loadRuns()
  if (runs.some((r) => r.status === 'queued' || r.status === 'running')) {
    saveRuns(runs.map((r) => (r.status === 'queued' || r.status === 'running'
      ? { ...r, status: 'failed', finished_at: now(), error: 'Interrupted: the page was closed or reloaded before this run finished.' } : r)))
  }
}

function effectiveConfig(b: BenchmarkCreate): BenchConfig {
  const spec = WORKLOADS[b.workload]
  if (!spec) throw invalid(`unknown workload; choose one of ${Object.keys(WORKLOADS).sort().join(', ')}`)
  const seed = b.seed ?? 1, repetitions = b.repetitions ?? 5, warmups = b.warmups ?? 1
  const strategies = (b.strategies ?? STRATEGY_VALUES) as string[]
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > MAX_SEED) throw invalid(`seed must be an integer between 0 and ${MAX_SEED}`)
  if (!Number.isInteger(repetitions) || repetitions < 1) throw invalid('repetitions must be ≥ 1')
  if (repetitions > LIMITS.max_benchmark_repetitions) throw limit(`repetitions exceeds the browser limit of ${LIMITS.max_benchmark_repetitions}`)
  if (!Number.isInteger(warmups) || warmups < 0 || warmups > 5) throw invalid('warmups must be between 0 and 5')
  if (!strategies.length) throw invalid('choose at least one strategy')
  if (new Set(strategies).size !== strategies.length) throw invalid('strategies must be unique')
  strategies.forEach(checkStrategy)
  const cfg = Object.fromEntries(OVERRIDABLE.map((k) => [k, b[k] ?? spec[k]])) as Record<(typeof OVERRIDABLE)[number], number>
  if (cfg.capacity < 4096) throw invalid('capacity must be ≥ 4096')
  if (cfg.num_ops < 100) throw invalid('num_ops must be ≥ 100')
  if (cfg.min_size < 1 || cfg.max_size < 1) throw invalid('sizes must be ≥ 1')
  if (cfg.capacity % 16) throw invalid('capacity must be a multiple of 16 (the allocation alignment)')
  if (cfg.capacity > LIMITS.max_heap_bytes) throw limit(`capacity exceeds the browser limit of ${LIMITS.max_heap_bytes} bytes`)
  if (cfg.num_ops > LIMITS.max_benchmark_ops) throw limit(`num_ops exceeds the browser limit of ${LIMITS.max_benchmark_ops}`)
  if (cfg.min_size > cfg.max_size) throw invalid('min_size must be <= max_size')
  if (cfg.max_size > cfg.capacity) throw invalid('max_size must be <= capacity')
  if ([cfg.p_alloc, cfg.p_free, cfg.p_realloc].some((p) => p < 0 || p > 1000)) throw invalid('probabilities must be between 0 and 1000')
  if (cfg.p_alloc <= 0) throw invalid('p_alloc must be positive, otherwise nothing is ever allocated')
  return { workload: b.workload, seed, repetitions, warmups, strategies: strategies as StrategyName[], ...cfg }
}

/** Runs in a Web Worker when available (keeps the page responsive); inline otherwise (tests, old browsers). */
function execute(cfg: BenchConfig): Promise<BenchOutput> {
  if (typeof Worker === 'undefined') return runBenchmark(cfg)
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./bench.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (ev: MessageEvent<{ ok: true; out: BenchOutput } | { ok: false; error: string }>) => {
      w.terminate()
      if (ev.data.ok) resolve(ev.data.out)
      else reject(new Error(ev.data.error))
    }
    w.onerror = (ev) => { w.terminate(); reject(new Error(ev.message || 'benchmark worker failed')) }
    w.postMessage(cfg)
  })
}

function updateRun(id: string, patch: Partial<StoredRun>): void {
  const runs = loadRuns()
  const i = runs.findIndex((r) => r.id === id)
  if (i < 0) return // deleted meanwhile
  runs[i] = { ...runs[i]!, ...patch }
  saveRuns(runs)
}

async function job(id: string, cfg: BenchConfig): Promise<void> {
  if (!loadRuns().some((r) => r.id === id)) return
  updateRun(id, { status: 'running', started_at: now() })
  try {
    const out = await execute(cfg)
    updateRun(id, { status: 'completed', finished_at: now(), sequence_hash: out.sequence_hash, op_counts: out.op_counts,
      engine_version: out.engine_version, timer_overhead_ns: out.timer_overhead_ns, timer_resolution_ns: out.timer_resolution_ns,
      results: out.results.map(({ heap_message: _m, ...r }) => r) as StoredRun['results'] })
  } catch (err) {
    updateRun(id, { status: 'failed', finished_at: now(), error: err instanceof ApiError ? err.message : `${(err as Error).name}: ${(err as Error).message}` })
  }
}

function getRun(id: string): StoredRun {
  recoverInterrupted()
  const run = loadRuns().find((r) => r.id === id)
  if (!run) throw notFound(`Benchmark run ${id} not found`)
  return run
}

function withSummary(run: StoredRun): BenchmarkRun {
  return { ...run, summary: run.status === 'completed' && run.results.length ? summarize(run) : null }
}

function completed(id: string): BenchmarkRun {
  const run = withSummary(getRun(id))
  if (run.status !== 'completed') throw conflict('Only completed benchmark runs can be analysed.')
  return run
}

const toSummary = ({ id, workload, status, error, seed, repetitions, warmups, strategies, config, created_at, started_at, finished_at }: StoredRun): BenchmarkRunSummary =>
  ({ id, workload, status, error, seed, repetitions, warmups, strategies, config, created_at, started_at, finished_at })

const CSV_METRICS = ['alloc_attempts', 'alloc_failures', 'alloc_fail_capacity', 'alloc_fail_fragmented', 'realloc_failures',
  'external_fragmentation', 'internal_fragmentation_ratio', 'memory_utilization', 'avg_blocks_searched',
  'blocks_searched_max', 'splits', 'coalesces', 'peak_requested_bytes', 'peak_allocated_capacity_bytes',
  'block_count', 'free_block_count', 'largest_free_block']

function exportCsv(d: BenchmarkRun): string {
  const head = ['run_id', 'workload', 'seed', 'capacity', 'num_ops', 'sequence_hash', 'engine_version', 'strategy',
    'skipped', ...CSV_METRICS, 'ops_per_second_median', 'ops_per_second_min', 'ops_per_second_max',
    'alloc_p50_ns', 'alloc_p95_ns', 'alloc_p99_ns', 'free_p50_ns', 'realloc_p50_ns', 'repetitions']
  const rows = d.results.map((r) => {
    const t = r.timing
    return [d.id, d.workload, d.seed, d.config.capacity, d.config.num_ops, d.sequence_hash, d.engine_version, r.strategy, r.skipped,
      ...CSV_METRICS.map((m) => (r.metrics as Record<string, number>)[m]), t.ops_per_second.median, t.ops_per_second.min, t.ops_per_second.max,
      t.alloc?.median_ns ?? '', t.alloc?.p95_ns ?? '', t.alloc?.p99_ns ?? '', t.free?.median_ns ?? '', t.realloc?.median_ns ?? '', d.repetitions]
  })
  return [head, ...rows].map((row) => row.map((v) => String(v ?? '')).join(',')).join('\n') + '\n'
}

const exportUrls = new Map<string, string>()

// ------------------------------------------------------------------ the API surface
const ready = <T>(fn: () => T | Promise<T>): Promise<T> => loadEngine().then(fn)

function simDiagnostics(id: string): SimulationDiagnostics {
  const e = engineFor(getSim(id))
  const snap = snapshotOf(e)
  const [valid] = e.validate()
  return { ...diagnoseHeap(snap.stats as Record<string, number>, snap.blocks, valid), stats_op_seq: snap.stats.op_seq }
}

export const localApi = {
  health: () => ready((): Health => ({ status: 'ok', engine_version: engineVersion(), database: 'browser storage', active_workers: engines.size })),
  listSimulations: () => ready(() => loadSims().sort((a, b) => b.created_at.localeCompare(a.created_at))),
  searchSimulations: (q: string) => ready(() => loadSims().filter((s) => s.name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))),
  getSimulation: (id: string) => ready(() => getSim(id)),
  createSimulation: (b: { name: string; capacity_bytes: number; strategy: Strategy }) => ready((): Simulation => {
    const name = b.name.trim()
    if (!name || name.length > 120) throw invalid('name must be 1–120 characters')
    checkCapacity(b.capacity_bytes)
    const strategy = checkStrategy(b.strategy)
    const e = new Engine(b.capacity_bytes, strategy)
    const t = now()
    const sim: Simulation = { id: newId(), name, capacity_bytes: b.capacity_bytes, strategy, op_count: 1, created_at: t, updated_at: t }
    const init: LoggedOp = { seq: 1, kind: 'init', size: b.capacity_bytes, count: null, strategy, target_id: null, result_status: 'ok',
      result_id: null, engine_op: null, call_ns: null, created_at: t }
    try {
      write(`ops.${sim.id}`, [init])
      saveSims([...loadSims(), sim])
    } catch (err) {
      e.close()
      remove(`ops.${sim.id}`)
      throw err
    }
    engines.set(sim.id, e)
    return sim
  }),
  updateSimulation: (id: string, b: { name?: string; strategy?: Strategy }) => ready((): Simulation => {
    const sim = getSim(id)
    if (b.name !== undefined) {
      const name = b.name.trim()
      if (!name || name.length > 120) throw invalid('name must be 1–120 characters')
      sim.name = name
    }
    if (b.strategy && b.strategy !== sim.strategy) {
      runOps(sim, [{ kind: 'set_strategy', strategy: checkStrategy(b.strategy) }])
      sim.strategy = b.strategy
    }
    sim.updated_at = now()
    saveSim(sim)
    return sim
  }),
  deleteSimulation: (id: string) => ready((): void => {
    getSim(id)
    dropEngine(id)
    remove(`ops.${id}`)
    saveSims(loadSims().filter((s) => s.id !== id))
  }),
  snapshot: (id: string) => ready(() => snapshotOf(engineFor(getSim(id)))),
  operations: (id: string, limitN = 200, offset = 0) => ready((): OperationList => {
    getSim(id)
    const ops = loadOps(id)
    return { total: ops.length, items: [...ops].reverse().slice(offset, offset + limitN) }
  }),
  allocate: (id: string, b: { size: number; zero_fill: boolean; repeat: number }) => ready(() => {
    checkSize(b.size, 'size')
    checkSize(b.repeat, 'repeat')
    if (b.repeat > LIMITS.max_repeat) throw limit(`repeat must be <= ${LIMITS.max_repeat}`)
    const req = b.zero_fill ? { kind: 'calloc', count: 1, size: b.size } : { kind: 'malloc', size: b.size }
    return { results: runOps(getSim(id), Array.from({ length: b.repeat }, () => ({ ...req }))) }
  }),
  free: (id: string, allocation_id: number) => ready(() => {
    if (!Number.isSafeInteger(allocation_id) || allocation_id < 0) throw invalid('allocation_id must be a non-negative integer')
    return runOps(getSim(id), [{ kind: 'free', target_id: allocation_id }])[0]!
  }),
  reallocate: (id: string, allocation_id: number, new_size: number) => ready(() => {
    if (!Number.isSafeInteger(allocation_id) || allocation_id < 0) throw invalid('allocation_id must be a non-negative integer')
    checkSize(new_size, 'new_size')
    return runOps(getSim(id), [{ kind: 'realloc', target_id: allocation_id, size: new_size }])[0]!
  }),
  reset: (id: string) => ready(() => runOps(getSim(id), [{ kind: 'reset' }])[0]!),
  replay: (id: string, upto: number) => ready((): ReplayOut => {
    const sim = getSim(id)
    if (!(upto >= 1 && upto <= sim.op_count)) throw invalid(`upto must be between 1 and ${sim.op_count} (operation 1 is the heap initialisation)`)
    const ops = loadOps(id)
    const e = replayInto(ops, upto) // a throw-away engine: the live heap and the log are untouched
    try {
      return { upto, total: sim.op_count, operation: ops.find((o) => o.seq === upto)!, snapshot: snapshotOf(e) }
    } finally {
      e.close()
    }
  }),

  workloads: () => Promise.resolve(Object.values(WORKLOADS) as Workload[]),
  workloadPreview: (key: string, seed: number, capacity: number, ops: number) => ready(async (): Promise<WorkloadPreview> => {
    const spec = WORKLOADS[key]
    if (!spec) throw notFound(`Unknown workload '${key}'`)
    if (capacity % 16) throw invalid('capacity must be a multiple of 16')
    const maxSize = Math.max(spec.min_size, Math.min(spec.max_size, Math.floor(capacity / 8)))
    const seq = generate({ ...spec, capacity, num_ops: ops, max_size: maxSize, min_size: Math.min(spec.min_size, maxSize) }, seed)
    return { key, seed, capacity_bytes: capacity, max_size: maxSize, total_ops: seq.length, returned_ops: seq.length,
      sequence_hash: await sequenceHash(seq), ops: seq.map(([k, slot, size]) => ({ kind: KIND_NAMES[k]!, slot, size })) }
  }),
  createBenchmark: (b: BenchmarkCreate) => ready((): BenchmarkRunSummary => {
    recoverInterrupted()
    const cfg = effectiveConfig(b)
    const { workload, seed, repetitions, warmups, strategies, ...config } = cfg
    const run: StoredRun = { id: newId(), workload, status: 'queued', error: null, seed, repetitions, warmups, strategies, config,
      created_at: now(), started_at: null, finished_at: null, sequence_hash: null, op_counts: null, engine_version: null,
      timer_overhead_ns: null, results: [], summary: null }
    saveRuns([run, ...loadRuns()])
    queue = queue.then(() => job(run.id, cfg)) // one at a time: concurrent runs would disturb each other's timing
    return toSummary(run)
  }),
  listBenchmarks: () => ready(() => {
    recoverInterrupted()
    const runs = loadRuns().sort((a, b) => b.created_at.localeCompare(a.created_at))
    return { total: runs.length, items: runs.slice(0, 50).map(toSummary) }
  }),
  getBenchmark: (id: string) => ready(() => withSummary(getRun(id))),
  deleteBenchmark: (id: string) => ready((): void => {
    const run = getRun(id)
    if (run.status === 'queued' || run.status === 'running') throw conflict('This run is still in progress and cannot be deleted yet.')
    saveRuns(loadRuns().filter((r) => r.id !== id))
  }),
  benchmarkExportUrl: (id: string, format: 'csv' | 'json'): string => {
    // Synchronous (used as an <a href>): build the file from stored results once; completed runs never change.
    const key = `${id}.${format}`
    const cached = exportUrls.get(key)
    if (cached) return cached
    const run = loadRuns().find((r) => r.id === id)
    if (!run || run.status !== 'completed') return '#'
    const d = withSummary(run)
    const blob = format === 'csv' ? new Blob([exportCsv(d)], { type: 'text/csv' }) : new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    exportUrls.set(key, url)
    return url
  },

  aiStatus: () => Promise.resolve<AIStatus>({ provider: 'offline', available: true, offline_always_available: true, model: null, label: OFFLINE_LABEL }),
  simDiagnostics: (id: string) => ready(() => simDiagnostics(id)),
  benchDiagnostics: (id: string) => ready((): Diagnostics => diagnoseBenchmark(completed(id))),
  analyze: (target: { kind: 'simulation' | 'benchmark'; id: string }, _useAi: boolean) => ready((): AnalysisOut => {
    // The static build has no AI provider: an API key can never be shipped to a browser safely. The deterministic
    // narrative is always used and labelled as such.
    const diagnostics = target.kind === 'simulation' ? simDiagnostics(target.id) : diagnoseBenchmark(completed(target.id))
    return { diagnostics, narrative: offlineNarrative(target.kind, diagnostics.findings) }
  }),

  learnExamples: () => Promise.resolve<LearnExample[]>(catalog()),
  learnRun: (id: string, strategy?: Strategy) => ready((): LearnRun => {
    const ex = exampleById(id)
    if (!ex) throw notFound(`Unknown example '${id}'`)
    return runExample(ex, checkStrategy(strategy ?? ex.strategy))
  }),
  settings: () => ready((): ServerSettings => ({ engine_version: engineVersion(), api_version: 'in-browser', database: 'browser storage',
    ai_provider: 'offline', limits: LIMITS })),
}

/** For tests: forget live engines so the next access rebuilds them from the stored log. */
export function _dropAllEnginesForTests(): void {
  for (const id of [...engines.keys()]) dropEngine(id)
  recovered = false
}

