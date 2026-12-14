/**
 * Browser binding to the C engine compiled to WebAssembly (the browser-only build's equivalent of
 * backend/app/workers/engine_ctypes.py).
 *
 * The C source is byte-for-byte the same as the native build; only the compiler differs (Emscripten instead of
 * gcc/clang). Struct layouts are mirrored by hand here exactly as in the ctypes binding, so `checkAbi()` compares
 * each layout size with the C `sizeof` exported by the module before anything else runs.
 *
 * Numbers: every engine value fits in a JS number (arena ≤ 1 GiB, counters far below 2^53), so uint64 fields are
 * read as BigInt and converted once, at this boundary.
 */
import createMemoraModule, { type MemoraModule } from './memora.mjs'

export const STATUS_NAMES: Record<number, string> = {
  0: 'ok', [-1]: 'invalid_arg', [-2]: 'zero_size', [-3]: 'overflow', [-4]: 'oom_capacity',
  [-5]: 'oom_fragmented', [-6]: 'invalid_id', [-7]: 'double_free', [-8]: 'use_after_free',
  [-9]: 'bounds', [-10]: 'corrupt', [-11]: 'host_no_memory', [-12]: 'buffer_too_small',
}
export const STRATEGY_CODES = { first_fit: 0, best_fit: 1, worst_fit: 2, next_fit: 3 } as const
export type StrategyName = keyof typeof STRATEGY_CODES
export const LAT_KINDS = { alloc: 0, free: 1, realloc: 2 } as const
export type LatKind = keyof typeof LAT_KINDS

// Field order mirrors memora_stats_t in engine/include/memora.h (same lists as engine_ctypes.py).
export const STATS_U64 = (
  'capacity_bytes header_bytes_per_block metadata_bytes allocated_capacity_bytes requested_bytes free_bytes ' +
  'internal_fragmentation_bytes active_allocations block_count free_block_count largest_free_block ' +
  'smallest_free_block peak_requested_bytes peak_allocated_capacity_bytes peak_active_allocations op_seq ' +
  'alloc_attempts alloc_successes alloc_failures alloc_fail_capacity alloc_fail_fragmented rejected_requests ' +
  'free_successes free_errors realloc_attempts realloc_successes realloc_failures realloc_in_place ' +
  'realloc_moved splits coalesces search_events blocks_searched_total blocks_searched_max ' +
  'total_requested_ever total_time_ns timed_calls'
).split(' ')
export const STATS_F64 = (
  'avg_allocation_size avg_live_allocation_size avg_blocks_searched allocation_success_rate ' +
  'external_fragmentation internal_fragmentation_ratio memory_utilization ops_per_second'
).split(' ')
const LAT_U64 = ['count', 'samples', 'sampled', 'min_ns', 'max_ns', 'total_ns']
const LAT_F64 = ['mean_ns', 'median_ns', 'p95_ns', 'p99_ns']
const BLOCK_U64 = ['header_offset', 'payload_offset', 'payload_capacity', 'requested', 'alloc_id', 'created_op', 'internal_fragmentation']

const SIZEOF = { config: 24, stats: (STATS_U64.length + STATS_F64.length) * 8, latency: 80, block: 64 }

export type Stats = Record<string, number>
export type Latency = Record<string, number>
export interface Block {
  header_offset: number; payload_offset: number; payload_capacity: number; requested: number
  alloc_id: number; created_op: number; internal_fragmentation: number; status: 'allocated' | 'free'
}

let modulePromise: Promise<MemoraModule> | null = null
let mod: MemoraModule | null = null

/** Loads and ABI-checks the module once. Every Engine needs this to have resolved. */
export async function loadEngine(): Promise<MemoraModule> {
  if (mod) return mod
  modulePromise ??= createMemoraModule().then((m) => {
    const pairs: [string, bigint, number][] = [
      ['config', m._memora_sizeof_config(), SIZEOF.config], ['stats', m._memora_sizeof_stats(), SIZEOF.stats],
      ['latency', m._memora_sizeof_latency(), SIZEOF.latency], ['block', m._memora_sizeof_block(), SIZEOF.block],
    ]
    for (const [name, c, js] of pairs) {
      if (Number(c) !== js) throw new Error(`ABI mismatch for ${name}: C=${c} JS=${js}`)
    }
    mod = m
    return m
  })
  return modulePromise
}

function need(): MemoraModule {
  if (!mod) throw new Error('engine not loaded: await loadEngine() first')
  return mod
}

export const engineVersion = (): string => { const m = need(); return m.UTF8ToString(m._memora_version()) }
export const timerOverheadNs = (): number => need()._memora_timer_overhead_ns()
export const headerSize = (): number => Number(need()._memora_header_size())

export class EngineError extends Error {}

/** One allocator instance. Call close() when done: the arena lives in wasm memory, not the JS heap. */
export class Engine {
  private h: number
  private readonly m: MemoraModule
  /** Scratch buffer reused for out-parameters (big enough for any single struct). */
  private readonly scratch: number

  constructor(capacity: number, strategy: StrategyName, timing = true) {
    this.m = need()
    this.scratch = this.m._malloc(SIZEOF.stats)
    const cfg = this.m._malloc(SIZEOF.config + 8)
    const out = cfg + SIZEOF.config
    const dv = this.dv()
    dv.setBigUint64(cfg, BigInt(capacity), true)
    dv.setUint32(cfg + 8, STRATEGY_CODES[strategy], true)
    dv.setUint32(cfg + 12, timing ? 1 : 0, true)
    dv.setBigUint64(cfg + 16, 0n, true)
    dv.setUint32(out, 0, true)
    const rc = this.m._memora_init(cfg, out)
    this.h = this.dv().getUint32(out, true)
    this.m._free(cfg)
    if (rc !== 0) {
      this.m._free(this.scratch)
      throw new EngineError(`memora_init failed: ${STATUS_NAMES[rc] ?? rc}`)
    }
  }

  /** A fresh view each time: memory growth replaces the underlying ArrayBuffer. */
  private dv(): DataView { return new DataView(this.m.HEAPU8.buffer) }

  close(): void {
    if (this.h) {
      this.m._memora_destroy(this.h)
      this.m._free(this.scratch)
      this.h = 0
    }
  }

  reset(): number { return this.m._memora_reset(this.h) }
  setStrategy(s: StrategyName): number { return this.m._memora_set_strategy(this.h, STRATEGY_CODES[s]) }

  malloc(size: number): [number, number] {
    const rc = this.m._memora_malloc(this.h, BigInt(size), this.scratch)
    return [rc, Number(this.dv().getBigUint64(this.scratch, true))]
  }

  calloc(count: number, size: number): [number, number] {
    const rc = this.m._memora_calloc(this.h, BigInt(count), BigInt(size), this.scratch)
    return [rc, Number(this.dv().getBigUint64(this.scratch, true))]
  }

  realloc(id: number, size: number): number { return this.m._memora_realloc(this.h, BigInt(id), BigInt(size)) }
  free(id: number): number { return this.m._memora_free(this.h, BigInt(id)) }

  private readStruct(ptr: number, u64: string[], f64: string[]): Record<string, number> {
    const dv = this.dv()
    const out: Record<string, number> = {}
    u64.forEach((n, i) => { out[n] = Number(dv.getBigUint64(ptr + i * 8, true)) })
    f64.forEach((n, i) => { out[n] = dv.getFloat64(ptr + (u64.length + i) * 8, true) })
    return out
  }

  stats(): Stats {
    this.check(this.m._memora_get_stats(this.h, this.scratch))
    return this.readStruct(this.scratch, STATS_U64, STATS_F64)
  }

  latency(kind: LatKind): Latency {
    this.check(this.m._memora_get_latency(this.h, LAT_KINDS[kind], this.scratch))
    return this.readStruct(this.scratch, LAT_U64, LAT_F64)
  }

  private readBlock(ptr: number): Block {
    const b = this.readStruct(ptr, BLOCK_U64, []) as unknown as Block
    b.status = this.dv().getUint32(ptr + 56, true) === 1 ? 'allocated' : 'free'
    return b
  }

  snapshot(): Block[] {
    // Two-call pattern: the first call reports the block count (BUFFER_TOO_SMALL is expected).
    this.m._memora_get_snapshot(this.h, 0, 0n, this.scratch)
    const n = Number(this.dv().getBigUint64(this.scratch, true))
    const buf = this.m._malloc(Math.max(n, 1) * SIZEOF.block)
    try {
      this.check(this.m._memora_get_snapshot(this.h, buf, BigInt(n), this.scratch))
      const out: Block[] = []
      for (let i = 0; i < n; i++) out.push(this.readBlock(buf + i * SIZEOF.block))
      return out
    } finally {
      this.m._free(buf)
    }
  }

  block(id: number): [number, Block | null] {
    const rc = this.m._memora_get_block(this.h, BigInt(id), this.scratch)
    return rc === 0 ? [rc, { ...this.readBlock(this.scratch), status: 'allocated' }] : [rc, null]
  }

  validate(): [boolean, string] {
    const buf = this.m._malloc(256)
    try {
      const rc = this.m._memora_validate_heap(this.h, buf, 256n)
      return [rc === 0, this.m.UTF8ToString(buf)]
    } finally {
      this.m._free(buf)
    }
  }

  private check(rc: number): void {
    if (rc !== 0) throw new EngineError(STATUS_NAMES[rc] ?? String(rc))
  }
}
