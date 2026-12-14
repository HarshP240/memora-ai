import type { components } from '@/types/api'

export type Block = components['schemas']['BlockOut']
export type HeapStats = components['schemas']['HeapStats']
export type Snapshot = components['schemas']['SnapshotOut']

export type SegmentKind = 'metadata' | 'used' | 'internal' | 'free'
export interface Segment { kind: SegmentKind; start: number; length: number }

/** Split one physical block into the byte ranges the UI paints (header, requested payload, slack, free payload). */
export function blockSegments(b: Block, headerBytes: number): Segment[] {
  const segs: Segment[] = [{ kind: 'metadata', start: b.header_offset, length: headerBytes }]
  if (b.status === 'allocated') {
    segs.push({ kind: 'used', start: b.payload_offset, length: b.requested })
    if (b.internal_fragmentation > 0)
      segs.push({ kind: 'internal', start: b.payload_offset + b.requested, length: b.internal_fragmentation })
  } else {
    segs.push({ kind: 'free', start: b.payload_offset, length: b.payload_capacity })
  }
  return segs
}

export const blockEnd = (b: Block): number => b.payload_offset + b.payload_capacity
export const blockTotal = (b: Block, headerBytes: number): number => headerBytes + b.payload_capacity
/** Stable identity across snapshots: allocation id for live blocks, header offset for free ones. */
export const blockKey = (b: Block): string => (b.status === 'allocated' ? `a${b.alloc_id}` : `f${b.header_offset}`)

export interface GridCell { kind: SegmentKind; blockIndex: number }

/**
 * Coarse grid: each cell covers `cellSize` bytes (>= 16, chosen so there are at most `maxCells`).
 * A cell takes the kind that covers the most of its bytes (ties favour metadata > internal > used > free so
 * small-but-important structures stay visible).
 */
export function gridCells(blocks: Block[], capacity: number, headerBytes: number, maxCells = 1024) {
  const cellSize = Math.max(16, Math.ceil(capacity / maxCells / 16) * 16)
  const n = Math.ceil(capacity / cellSize)
  const weight: Record<SegmentKind, number>[] = Array.from({ length: n }, () => ({ metadata: 0, used: 0, internal: 0, free: 0 }))
  const owner = new Array<number>(n).fill(0)
  blocks.forEach((b, bi) => {
    for (const s of blockSegments(b, headerBytes)) {
      let pos = s.start
      const end = s.start + s.length
      while (pos < end) {
        const ci = Math.floor(pos / cellSize)
        const cellEnd = (ci + 1) * cellSize
        const take = Math.min(end, cellEnd) - pos
        const w = weight[ci]
        if (w) w[s.kind] += take
        if (pos === b.header_offset || owner[ci] === 0) owner[ci] = bi
        pos += take
      }
    }
  })
  const order: SegmentKind[] = ['metadata', 'internal', 'used', 'free']
  const cells: GridCell[] = weight.map((w, i) => {
    let best: SegmentKind = 'free'
    let bestW = -1
    for (const k of order) if (w[k] > bestW) { best = k; bestW = w[k] }
    return { kind: best, blockIndex: owner[i] ?? 0 }
  })
  return { cellSize, cells }
}

export const SEGMENT_LABEL: Record<SegmentKind, string> = {
  metadata: 'Metadata (block header)', used: 'Allocated (requested bytes)',
  internal: 'Internal fragmentation (slack)', free: 'Free',
}
