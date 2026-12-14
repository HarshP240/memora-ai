import { useEffect, useRef, useState } from 'react'

import { Badge } from '@/components/ui/primitives'
import type { OperationItem } from '@/services/api'
import { cn } from '@/utils/cn'
import { formatBytes, hex } from '@/utils/format'
import { type Block, blockKey, blockTotal, blockEnd, gridCells, SEGMENT_LABEL, type SegmentKind, type Snapshot } from '@/utils/heap'

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(800)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    setW(el.clientWidth || 800)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setW(el.clientWidth || 800))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

const blockLabel = (b: Block) =>
  b.status === 'allocated'
    ? `#${b.alloc_id} ${formatBytes(b.requested)}. Allocation ${b.alloc_id}: requested ${b.requested} bytes, capacity ${b.payload_capacity}, offset ${b.payload_offset} to ${blockEnd(b)}`
    : `free ${formatBytes(b.payload_capacity)}. Free block: ${b.payload_capacity} bytes at offset ${b.payload_offset}`

export function Legend({ showFail = true }: { showFail?: boolean }) {
  const items: { cls: string; kind: SegmentKind | 'fail'; text: string }[] = [
    { cls: 'seg-used', kind: 'used', text: 'Allocated' },
    { cls: 'seg-free', kind: 'free', text: 'Free' },
    { cls: 'seg-internal', kind: 'internal', text: 'Internal fragmentation' },
    { cls: 'seg-meta', kind: 'metadata', text: 'Metadata (header)' },
    ...(showFail ? [{ cls: 'seg-fail', kind: 'fail' as const, text: 'Failed / warning' }] : []),
  ]
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
      {items.map((i) => (
        <li key={i.kind} className="flex items-center gap-1.5">
          <span className={cn('inline-block h-3 w-5 rounded-sm border border-white/10', i.cls)} aria-hidden />
          {i.text}
        </li>
      ))}
    </ul>
  )
}

interface HeapProps {
  snapshot: Snapshot
  selectedKey?: string | null
  onSelect?: (b: Block) => void
}

/** Proportional memory bar: each block's width is its share of the arena (header + payload). */
export function HorizontalHeap({ snapshot, selectedKey, onSelect, zoom = 1, height = 84 }: HeapProps & { zoom?: number; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  // "Fresh" = blocks absent from the previous snapshot (they get an entry animation). Tracked with the render-time
  // state-adjustment pattern instead of a ref, so render stays pure.
  const [track, setTrack] = useState<{ snap: Snapshot | null; seen: Set<string>; fresh: Set<string> }>({ snap: null, seen: new Set(), fresh: new Set() })
  let fresh = track.fresh
  if (track.snap !== snapshot) {
    const keys = snapshot.blocks.map(blockKey)
    fresh = new Set(keys.filter((k) => !track.seen.has(k)))
    setTrack({ snap: snapshot, seen: new Set(keys), fresh })
  }
  const cap = snapshot.capacity_bytes
  const hdr = snapshot.header_bytes_per_block
  const px = width * zoom
  const ticks = [0, 0.25, 0.5, 0.75, 1]

  return (
    <div ref={ref} className="w-full overflow-x-auto rounded-md border border-border bg-bg pb-1" data-testid="heap-scroll">
      <div className="relative" style={{ width: `${zoom * 100}%`, height }} role="group" aria-label={`Heap of ${cap} bytes, ${snapshot.blocks.length} ${snapshot.blocks.length === 1 ? 'block' : 'blocks'}`}>
        {snapshot.blocks.map((b) => {
          const key = blockKey(b)
          const total = blockTotal(b, hdr)
          const blockPx = (total / cap) * px
          const sel = key === selectedKey
          const hdrPct = (hdr / total) * 100
          const usedPct = b.status === 'allocated' ? (b.requested / total) * 100 : 0
          const slackPct = b.status === 'allocated' ? (b.internal_fragmentation / total) * 100 : 0
          const freePct = b.status === 'free' ? (b.payload_capacity / total) * 100 : 0
          return (
            <button
              key={key} type="button" data-testid={`block-${key}`} data-status={b.status}
              aria-label={blockLabel(b)} aria-pressed={sel} title={blockLabel(b)}
              onClick={() => onSelect?.(b)}
              disabled={!onSelect}
              className={cn('heap-block absolute top-0 flex h-full overflow-hidden border-x border-black/40 text-left', fresh.has(key) && 'block-enter',
                sel ? 'z-10 outline outline-2 -outline-offset-2 outline-cyan' : 'hover:brightness-125', onSelect ? 'cursor-pointer' : 'cursor-default')}
              style={{ left: `${(b.header_offset / cap) * 100}%`, width: `${(total / cap) * 100}%`, minWidth: 3 }}
            >
              <span className="seg-meta h-full shrink-0" style={{ width: `${hdrPct}%` }} />
              {b.status === 'allocated' ? (
                <>
                  <span className="seg-used relative flex h-full items-start overflow-hidden" style={{ width: `${usedPct}%` }}>
                    {blockPx >= 44 && <span className="num px-1 pt-1 text-[11px] font-semibold leading-tight text-white">#{b.alloc_id}{blockPx >= 90 && <><br /><span className="font-normal opacity-90">{formatBytes(b.requested)}</span></>}</span>}
                  </span>
                  {slackPct > 0 && <span className="seg-internal h-full" style={{ width: `${slackPct}%` }} />}
                </>
              ) : (
                <span className="seg-free flex h-full items-start overflow-hidden" style={{ width: `${freePct}%` }}>
                  {blockPx >= 52 && <span className="num px-1 pt-1 text-[11px] font-semibold leading-tight text-white drop-shadow">free<br /><span className="font-normal">{formatBytes(b.payload_capacity)}</span></span>}
                </span>
              )}
            </button>
          )
        })}
      </div>
      <div className="num relative mx-0 h-5 text-[10px] text-muted" style={{ width: `${zoom * 100}%` }} aria-hidden>
        {ticks.map((t) => (
          <span key={t} className="absolute top-0.5" style={{ left: `${t * 100}%`, transform: t === 1 ? 'translateX(-100%)' : t === 0 ? 'none' : 'translateX(-50%)' }}>{hex(Math.round(cap * t))}</span>
        ))}
      </div>
    </div>
  )
}

const CELL_CLASS: Record<SegmentKind, string> = { metadata: 'seg-meta', used: 'seg-used', internal: 'seg-internal', free: 'seg-free' }

/** Fixed-size cells (each = N bytes). Coarse but scales to large heaps; use the table for exact numbers. */
export function HeapGrid({ snapshot, selectedKey, onSelect }: HeapProps) {
  const { cellSize, cells } = gridCells(snapshot.blocks, snapshot.capacity_bytes, snapshot.header_bytes_per_block)
  return (
    <div>
      <p className="mb-2 text-xs text-muted">Each cell = <span className="num">{cellSize}</span> bytes; a cell shows the kind covering most of its bytes. Use the Table view for exact values.</p>
      <div className="grid gap-px rounded-md border border-border bg-bg p-1" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(14px, 1fr))' }}
        role="img" aria-label={`Memory grid of ${cells.length} cells of ${cellSize} bytes`} data-testid="heap-grid">
        {cells.map((c, i) => {
          const b = snapshot.blocks[c.blockIndex]
          const sel = !!b && blockKey(b) === selectedKey
          return (
            <div key={i} data-kind={c.kind} title={b ? `${i * cellSize}–${(i + 1) * cellSize - 1}: ${SEGMENT_LABEL[c.kind]}` : ''}
              onClick={() => b && onSelect?.(b)}
              className={cn('aspect-square cursor-pointer rounded-[2px]', CELL_CLASS[c.kind], sel && 'outline outline-2 outline-cyan')} />
          )
        })}
      </div>
    </div>
  )
}

export function BlockTable({ snapshot, selectedKey, onSelect }: HeapProps) {
  return (
    <div className="max-h-[26rem] overflow-auto rounded-md border border-border">
      <table className="num w-full min-w-[40rem] text-left text-xs">
        <caption className="sr-only">All heap blocks in address order</caption>
        <thead className="sticky top-0 bg-card2 text-muted">
          <tr>{['#', 'State', 'ID', 'Header', 'Payload start', 'Payload end', 'Capacity', 'Requested', 'Slack', 'Created op'].map((h) => <th key={h} scope="col" className="px-2 py-1.5 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody>
          {snapshot.blocks.map((b, i) => {
            const key = blockKey(b)
            return (
              <tr key={key} tabIndex={0} aria-selected={key === selectedKey} data-testid={`row-${key}`}
                onClick={() => onSelect?.(b)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onSelect?.(b))}
                className={cn('cursor-pointer border-t border-border hover:bg-card2', key === selectedKey && 'bg-primary/15')}>
                <td className="px-2 py-1">{i}</td>
                <td className="px-2 py-1">{b.status === 'allocated' ? <Badge tone="info">allocated</Badge> : <Badge tone="ok">free</Badge>}</td>
                <td className="px-2 py-1">{b.status === 'allocated' ? b.alloc_id : '—'}</td>
                <td className="px-2 py-1">{b.header_offset}</td>
                <td className="px-2 py-1">{b.payload_offset}</td>
                <td className="px-2 py-1">{blockEnd(b)}</td>
                <td className="px-2 py-1">{b.payload_capacity}</td>
                <td className="px-2 py-1">{b.status === 'allocated' ? b.requested : '—'}</td>
                <td className="px-2 py-1">{b.status === 'allocated' ? b.internal_fragmentation : '—'}</td>
                <td className="px-2 py-1">{b.status === 'allocated' ? b.created_op : '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const KIND_LETTER: Record<string, string> = { init: 'I', malloc: 'M', calloc: 'C', realloc: 'R', free: 'F', reset: '⟲', set_strategy: 'S' }

export function opSummary(o: OperationItem): string {
  switch (o.kind) {
    case 'malloc': return `malloc(${o.size})`
    case 'calloc': return `calloc(${o.count}×${o.size})`
    case 'realloc': return `realloc(#${o.target_id}, ${o.size})`
    case 'free': return `free(#${o.target_id})`
    case 'init': return `init(${o.size} B, ${o.strategy})`
    case 'set_strategy': return `strategy → ${o.strategy}`
    default: return o.kind
  }
}

/** Oldest → newest sequence of operations; failures are red and also carry text, not just colour. */
export function OpTimeline({ ops, onPick }: { ops: OperationItem[]; onPick?: (allocId: number) => void }) {
  const chrono = [...ops].reverse()
  return (
    <ol className="flex flex-wrap gap-1.5" aria-label="Operation timeline" data-testid="timeline">
      {chrono.map((o) => {
        const bad = o.result_status !== 'ok'
        const id = o.result_id || o.target_id || 0
        return (
          <li key={o.seq}>
            <button type="button" onClick={() => id && onPick?.(id)} title={`#${o.seq} ${opSummary(o)} → ${o.result_status}`}
              className={cn('num flex h-14 w-16 flex-col items-center justify-center rounded-md border text-[11px] leading-tight',
                bad ? 'border-danger bg-danger/15 text-bad' : 'border-border bg-card2 text-fg hover:border-primary')}>
              <span className="text-muted">#{o.seq}</span>
              <span className="text-sm font-semibold">{KIND_LETTER[o.kind] ?? '?'}{id ? ` ${id}` : ''}</span>
              {bad && <span className="max-w-full truncate px-0.5 text-[10px]">{o.result_status}</span>}
            </button>
          </li>
        )
      })}
    </ol>
  )
}
