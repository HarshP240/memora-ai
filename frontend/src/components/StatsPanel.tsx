import { Tip } from '@/components/ui/tooltip'
import { Card, CardHeader } from '@/components/ui/primitives'
import type { HeapStats } from '@/services/api'
import { cn } from '@/utils/cn'
import { formatBytes, int, pct } from '@/utils/format'

export interface Tile { label: string; value: string; sub?: string; tip: string; tone?: 'bad' | 'warn' }

/** Every number comes straight from the engine's stats; tooltips state the formula (docs/metrics.md). */
export function statTiles(s: HeapStats): Tile[] {
  return [
    { label: 'Utilization', value: pct(s.memory_utilization), sub: `${formatBytes(s.requested_bytes)} requested`, tip: 'requested bytes ÷ heap capacity' },
    { label: 'External fragmentation', value: pct(s.external_fragmentation), sub: `largest free ${formatBytes(s.largest_free_block)}`,
      tip: '1 − largest free block ÷ total free bytes. Defined as 0% when nothing is free.', tone: s.external_fragmentation > 0.5 ? 'warn' : undefined },
    { label: 'Internal fragmentation', value: pct(s.internal_fragmentation_ratio), sub: `${s.internal_fragmentation_bytes} B slack`, tip: '(allocated capacity − requested) ÷ allocated capacity' },
    { label: 'Active allocations', value: int(s.active_allocations), sub: `peak ${int(s.peak_active_allocations)}`, tip: 'Live allocations right now, and the maximum reached' },
    { label: 'Free memory', value: formatBytes(s.free_bytes), sub: `${s.free_block_count} free block${s.free_block_count === 1 ? '' : 's'}`, tip: 'Sum of free-block payload capacity' },
    { label: 'Metadata overhead', value: formatBytes(s.metadata_bytes), sub: `${s.block_count} × ${s.header_bytes_per_block} B headers`, tip: 'block count × header size (headers live inside the arena)' },
    { label: 'Allocation success', value: s.alloc_attempts ? pct(s.allocation_success_rate) : '—', sub: `${s.alloc_failures} failed of ${s.alloc_attempts}`,
      tip: 'successful ÷ attempted malloc/calloc (shown as — until there is an attempt)', tone: s.alloc_failures > 0 ? 'bad' : undefined },
    { label: 'Avg blocks searched', value: s.search_events ? s.avg_blocks_searched.toFixed(2) : '—', sub: `max ${s.blocks_searched_max}`, tip: 'free-list nodes inspected per search (malloc, calloc, moving realloc)' },
  ]
}

export function StatsPanel({ stats, columns = 'grid-cols-2' }: { stats: HeapStats; columns?: string }) {
  return (
    <div className={cn('grid gap-3', columns)} data-testid="stats">
      {statTiles(stats).map((t) => (
        <Tip key={t.label} label={t.tip}>
          <Card className={cn('px-3 py-2.5', t.tone === 'bad' && 'border-danger/50', t.tone === 'warn' && 'border-warning/50')} tabIndex={0}>
            <div className="text-[11px] uppercase tracking-wide text-muted">{t.label}</div>
            <div className="num mt-0.5 text-xl font-semibold" data-testid={`stat-${t.label}`}>{t.value}</div>
            {t.sub && <div className="num text-xs text-muted">{t.sub}</div>}
          </Card>
        </Tip>
      ))}
    </div>
  )
}

export const StatsCard = ({ stats }: { stats: HeapStats }) => (
  <Card><CardHeader title="Live statistics" /><div className="p-3"><StatsPanel stats={stats} columns="grid-cols-2 xl:grid-cols-4" /></div></Card>
)
