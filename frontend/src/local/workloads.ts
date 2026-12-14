/**
 * Port of backend/app/benchmarks/{prng,workloads}.py for the browser-only build.
 *
 * It must stay bit-for-bit identical to the Python generator: the same workload + seed produces the same logical
 * operation list, and therefore the same `sequence_hash`, in both builds (tests/local/workloads.test.ts pins
 * hashes produced by the Python backend). A *logical* op names a slot, never an allocation id, because ids and
 * placement differ between strategies; every strategy is handed exactly the same list.
 */

const MASK = (1n << 64n) - 1n

/** SplitMix64 (Steele, Lea & Flood 2014). BigInt because the algorithm needs exact 64-bit wrap-around. */
export class SplitMix64 {
  private state: bigint
  constructor(seed: number | bigint) { this.state = BigInt(seed) & MASK }
  next(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK
    let z = this.state
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK
    return z ^ (z >> 31n)
  }
  /** Integer in [0, n). Modulo bias < n/2^64: negligible for n ≤ 2^32. */
  below(n: number): number { return Number(this.next() % BigInt(n)) }
}

export const ALLOC = 0, FREE = 1, REALLOC = 2
export const KIND_NAMES = ['alloc', 'free', 'realloc'] as const
export type Op = [kind: number, slot: number, size: number]

export interface WorkloadSpec {
  key: string; name: string; description: string
  mode: 'mix' | 'sequential' | 'fragmentation'
  size_dist: 'uniform' | 'small_skew' | 'bimodal'
  free_policy: 'random' | 'lifo' | 'fifo' | 'long_short'
  capacity: number; num_ops: number; min_size: number; max_size: number
  p_alloc: number; p_free: number; p_realloc: number
  target_fill: number; long_fraction: number
}

const KiB = 1024
const W = (key: string, name: string, description: string, mode: WorkloadSpec['mode'], size_dist: WorkloadSpec['size_dist'],
  free_policy: WorkloadSpec['free_policy'], capacity: number, num_ops: number, min_size: number, max_size: number,
  p_alloc: number, p_free: number, p_realloc: number, target_fill: number, long_fraction = 0): WorkloadSpec =>
  ({ key, name, description, mode, size_dist, free_policy, capacity, num_ops, min_size, max_size, p_alloc, p_free, p_realloc, target_fill, long_fraction })

export const WORKLOADS: Record<string, WorkloadSpec> = Object.fromEntries([
  W('small_frequent', 'Small frequent allocations', 'Many tiny requests (16-128 B), like a parser or a linked structure.',
    'mix', 'uniform', 'random', 1024 * KiB, 50_000, 16, 128, 55, 45, 0, 0.5),
  W('large_allocations', 'Large allocations', 'Few big requests (8-64 KiB) that stress contiguous space.',
    'mix', 'uniform', 'random', 4096 * KiB, 10_000, 8 * KiB, 64 * KiB, 50, 50, 0, 0.6),
  W('random_alloc_free', 'Random alloc/free', 'Uniformly random sizes and lifetimes: a neutral baseline.',
    'mix', 'uniform', 'random', 1024 * KiB, 50_000, 16, 4 * KiB, 50, 50, 0, 0.6),
  W('fragmentation_stress', 'Fragmentation stress',
    'Fill with small blocks, free every other one, then request mixed sizes up to 3x larger: holes fit some, not others.',
    'fragmentation', 'uniform', 'random', 1024 * KiB, 50_000, 64, 2048, 50, 50, 0, 0.6),
  W('long_lived', 'Long-lived allocations', 'Most allocations are never freed; a minority churn around them.',
    'mix', 'small_skew', 'long_short', 1024 * KiB, 50_000, 16, 2 * KiB, 55, 45, 0, 0.7, 0.8),
  W('short_lived', 'Short-lived allocations', 'Allocate then free almost immediately (LIFO), like stack-like temporaries.',
    'mix', 'small_skew', 'lifo', 1024 * KiB, 50_000, 16, 2 * KiB, 50, 50, 0, 0.3),
  W('mixed_application', 'Mixed application', 'Skewed sizes (mostly small, a few large), some reallocs, some long-lived data.',
    'mix', 'small_skew', 'long_short', 1024 * KiB, 50_000, 16, 8 * KiB, 50, 40, 10, 0.6, 0.2),
  W('sequential', 'Sequential fill and drain', 'Allocate until the heap is about full, free everything in allocation order, repeat.',
    'sequential', 'uniform', 'fifo', 1024 * KiB, 50_000, 16, 1 * KiB, 50, 50, 0, 0.9),
  W('realloc_heavy', 'Realloc-heavy', 'Buffers that keep growing and shrinking, forcing moves and splits.',
    'mix', 'uniform', 'random', 1024 * KiB, 50_000, 16, 4 * KiB, 25, 25, 50, 0.6),
  W('limited_memory', 'Limited memory', 'Demand near capacity: failures are expected and the classification matters.',
    'mix', 'bimodal', 'random', 256 * KiB, 50_000, 16, 16 * KiB, 55, 45, 0, 1.0),
].map((w) => [w.key, w]))

/** Live-slot bookkeeping with O(1) pick/remove for each free policy (mirrors Python's _Live). */
class Live {
  items: number[] = []
  head = 0                       // fifo: index of the oldest live entry
  long: number[] = []            // long_short: allocations the mix never frees
  sizeOf = new Map<number, number>()
  bytes = 0
  constructor(readonly policy: WorkloadSpec['free_policy']) {}

  get length(): number { return this.items.length - this.head + this.long.length }

  add(slot: number, size: number, isLong = false): void {
    (isLong ? this.long : this.items).push(slot)
    this.sizeOf.set(slot, size)
    this.bytes += size
  }

  resize(slot: number, size: number): void {
    this.bytes += size - this.sizeOf.get(slot)!
    this.sizeOf.set(slot, size)
  }

  private swapPop(lst: number[], rng: SplitMix64): number {
    const i = rng.below(lst.length)
    const last = lst.length - 1;
    [lst[i], lst[last]] = [lst[last]!, lst[i]!]
    return lst.pop()!
  }

  pickFree(rng: SplitMix64): number {
    let slot: number
    if (this.policy === 'lifo' && this.items.length > this.head) {
      slot = this.items.pop()!
    } else if (this.policy === 'fifo' && this.items.length > this.head) {
      slot = this.items[this.head]!
      this.head += 1
      if (this.head > 4096 && this.head * 2 > this.items.length) { // compact occasionally
        this.items = this.items.slice(this.head)
        this.head = 0
      }
    } else if ((this.policy === 'random' || this.policy === 'long_short') && this.items.length) {
      slot = this.swapPop(this.items, rng)
    } else { // only long-lived entries remain
      slot = this.swapPop(this.long, rng)
    }
    this.bytes -= this.sizeOf.get(slot)!
    this.sizeOf.delete(slot)
    return slot
  }

  pickAny(rng: SplitMix64): number {
    const nItems = this.items.length - this.head
    const i = rng.below(nItems + this.long.length)
    return i < nItems ? this.items[this.head + i]! : this.long[i - nItems]!
  }
}

const fdiv = (a: number, b: number) => Math.floor(a / b)

function drawSize(rng: SplitMix64, dist: WorkloadSpec['size_dist'], lo: number, hi: number): number {
  const span = hi - lo
  const r = rng.below(100)
  if (dist === 'uniform' || span < 16) return lo + rng.below(span + 1)
  if (dist === 'small_skew') { // 80% in the smallest 1/16 of the range, 17% mid, 3% large
    if (r < 80) return lo + rng.below(Math.max(fdiv(span, 16), 1) + 1)
    if (r < 97) return lo + fdiv(span, 16) + rng.below(fdiv(span, 4) + 1)
    return lo + fdiv(span, 2) + rng.below(fdiv(span, 2) + 1)
  }
  const band = Math.max(fdiv(span, 16), 1) // bimodal: half small, half large
  return r < 50 ? lo + rng.below(band + 1) : hi - rng.below(band + 1)
}

/** Deterministic logical operation list for `spec` and `seed`. Pure: no allocator involved. */
export function generate(spec: WorkloadSpec, seed: number): Op[] {
  const rng = new SplitMix64(seed)
  const ops: Op[] = []
  const live = new Live(spec.free_policy)
  const target = Math.trunc(spec.target_fill * spec.capacity)
  let nextSlot = 0

  const doAlloc = (size: number) => {
    const isLong = spec.free_policy === 'long_short' && rng.below(10_000) < spec.long_fraction * 10_000
    ops.push([ALLOC, nextSlot, size])
    live.add(nextSlot, size, isLong)
    nextSlot += 1
  }
  const doFree = () => { ops.push([FREE, live.pickFree(rng), 0]) }

  if (spec.mode === 'mix') {
    const total = spec.p_alloc + spec.p_free + spec.p_realloc
    const aCut = Math.trunc(1000 * spec.p_alloc / total), fCut = Math.trunc(1000 * (spec.p_alloc + spec.p_free) / total)
    while (ops.length < spec.num_ops) {
      const r = rng.below(1000)
      let kind = r < aCut ? ALLOC : r < fCut ? FREE : REALLOC
      if (live.length === 0) kind = ALLOC
      else if (live.bytes >= target && kind === ALLOC) kind = FREE // logical demand cap
      else if (kind === FREE && spec.free_policy === 'long_short' && !live.items.length && live.bytes < target) kind = ALLOC
      if (kind === ALLOC) doAlloc(drawSize(rng, spec.size_dist, spec.min_size, spec.max_size))
      else if (kind === FREE) doFree()
      else {
        const slot = live.pickAny(rng)
        const size = drawSize(rng, spec.size_dist, spec.min_size, spec.max_size)
        ops.push([REALLOC, slot, size])
        live.resize(slot, size)
      }
    }
  } else if (spec.mode === 'sequential') {
    while (ops.length < spec.num_ops) {
      while (live.bytes < target && ops.length < spec.num_ops) doAlloc(drawSize(rng, spec.size_dist, spec.min_size, spec.max_size))
      while (live.length && ops.length < spec.num_ops) doFree()
    }
  } else {
    const smallHi = Math.max(spec.min_size, fdiv(spec.max_size, 4))
    while (ops.length < spec.num_ops) {
      const order: number[] = []
      while (live.bytes < target && ops.length < spec.num_ops) { // 1. fill with small blocks
        order.push(nextSlot)
        doAlloc(drawSize(rng, 'uniform', spec.min_size, smallHi))
      }
      for (let i = 0; i < order.length; i += 2) { // 2. free every other block
        if (ops.length >= spec.num_ops) break
        const slot = order[i]!
        ops.push([FREE, slot, 0])
        live.bytes -= live.sizeOf.get(slot)!
        live.sizeOf.delete(slot)
      }
      live.items = live.items.filter((s) => live.sizeOf.has(s))
      const largeTarget = Math.trunc(0.9 * spec.capacity)
      let nLarge = 0
      while (live.bytes < largeTarget && ops.length < spec.num_ops && nLarge < 4096) { // 3. larger requests
        doAlloc(drawSize(rng, 'uniform', spec.min_size, smallHi * 3))
        nLarge += 1
      }
      while (live.length && ops.length < spec.num_ops) doFree() // 4. drain, start over
    }
  }
  return ops.slice(0, spec.num_ops)
}

/** SHA-256 over the packed ops ("<BII": kind byte, slot u32 LE, size u32 LE), identical to the Python hash. */
export async function sequenceHash(ops: Op[]): Promise<string> {
  const buf = new ArrayBuffer(ops.length * 9)
  const dv = new DataView(buf)
  ops.forEach(([k, s, z], i) => {
    dv.setUint8(i * 9, k)
    dv.setUint32(i * 9 + 1, s, true)
    dv.setUint32(i * 9 + 5, z, true)
  })
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export interface OpCounts { alloc: number; free: number; realloc: number; slots: number; peak_logical_live_bytes: number }

export function countOps(ops: Op[]): OpCounts {
  const c: OpCounts = { alloc: 0, free: 0, realloc: 0, slots: 0, peak_logical_live_bytes: 0 }
  const liveSize = new Map<number, number>()
  let live = 0
  for (const [kind, slot, size] of ops) {
    if (kind === ALLOC) { c.alloc += 1; liveSize.set(slot, size); live += size }
    else if (kind === FREE) { c.free += 1; live -= liveSize.get(slot)!; liveSize.delete(slot) }
    else { c.realloc += 1; live += size - liveSize.get(slot)!; liveSize.set(slot, size) }
    c.peak_logical_live_bytes = Math.max(c.peak_logical_live_bytes, live)
  }
  c.slots = c.alloc
  return c
}
