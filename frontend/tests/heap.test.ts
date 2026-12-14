import { describe, expect, it } from 'vitest'

import { snapshot, HDR } from './fixtures'
import { formatBytes, hex, pct } from '@/utils/format'
import { blockEnd, blockKey, blockSegments, blockTotal, gridCells } from '@/utils/heap'

describe('heap geometry', () => {
  const snap = snapshot()

  it('blocks tile the arena exactly (fixture sanity)', () => {
    expect(snap.blocks.reduce((n, b) => n + blockTotal(b, HDR), 0)).toBe(snap.capacity_bytes)
  })

  it('segments of every block sum to the block total and never overlap', () => {
    for (const b of snap.blocks) {
      const segs = blockSegments(b, HDR)
      expect(segs.reduce((n, s) => n + s.length, 0)).toBe(blockTotal(b, HDR))
      let cursor = b.header_offset
      for (const s of segs) { expect(s.start).toBe(cursor); cursor += s.length }
    }
  })

  it('allocated block = header + requested + slack; free block = header + free', () => {
    const [a, f] = [snap.blocks[0]!, snap.blocks[1]!]
    expect(blockSegments(a, HDR).map((s) => [s.kind, s.length])).toEqual([['metadata', 48], ['used', 100], ['internal', 12]])
    expect(blockSegments(f, HDR).map((s) => [s.kind, s.length])).toEqual([['metadata', 48], ['free', 112]])
  })

  it('omits the slack segment when there is none', () => {
    const exact = { ...snap.blocks[0]!, requested: 112, internal_fragmentation: 0 }
    expect(blockSegments(exact, HDR).map((s) => s.kind)).toEqual(['metadata', 'used'])
  })

  it('end offset and identity keys', () => {
    expect(blockEnd(snap.blocks[0]!)).toBe(160)
    expect(blockKey(snap.blocks[0]!)).toBe('a1')
    expect(blockKey(snap.blocks[1]!)).toBe('f160') // free blocks are identified by position
  })

  it('grid: <= maxCells, cell size multiple of 16, covers the capacity', () => {
    const g = gridCells(snap.blocks, 1024, HDR, 1024)
    expect(g.cellSize).toBe(16)
    expect(g.cells).toHaveLength(64)
    expect(g.cells[0]!.kind).toBe('metadata')      // first 48 B are the header (cells 0..2)
    expect(g.cells[2]!.kind).toBe('metadata')
    expect(g.cells[3]!.kind).toBe('used')          // payload starts at 48
    expect(g.cells[9]!.kind).toBe('internal')      // 48+100=148 → slack at 148..160 lives in cell 9 (144..159)
    expect(g.cells[63]!.kind).toBe('free')
    const big = gridCells(snap.blocks, 1 << 20, HDR, 1024)
    expect(big.cells.length).toBeLessThanOrEqual(1024)
    expect(big.cellSize % 16).toBe(0)
  })
})

describe('formatting', () => {
  it('formats bytes, percents and hex', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KiB')
    expect(formatBytes(1048576)).toBe('1.0 MiB')
    expect(pct(0.31818)).toBe('31.8%')
    expect(hex(208)).toBe('0x00D0')
  })
})
