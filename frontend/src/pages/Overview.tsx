import { Cpu, Database } from 'lucide-react'
import { Link } from 'react-router-dom'
import { lazy, Suspense } from 'react'

import { HorizontalHeap, Legend as HeapLegend } from '@/components/HeapViews'
import { FindingsStrip } from '@/components/analysis/FindingsStrip'
import { OperationHistory } from '@/components/OperationHistory'
import { StatsPanel } from '@/components/StatsPanel'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, EmptyState, ErrorState, Skeleton } from '@/components/ui/primitives'
import { useOperations, useSnapshot } from '@/hooks/queries'
import { useShell } from '@/pages/context'

const TrendChart = lazy(() => import('@/components/TrendChart'))
import { formatBytes } from '@/utils/format'
import { useStatsHistory } from '@/utils/statsHistory'

export default function Overview() {
  const { active, loading, error, refetch, openCreate } = useShell()
  const snap = useSnapshot(active?.id)
  const ops = useOperations(active?.id, 50)
  const history = useStatsHistory(active?.id)

  if (error) return <ErrorState message={error.message} onRetry={refetch} />
  if (loading) return <div className="space-y-4"><Skeleton className="h-24" /><Skeleton className="h-64" /></div>
  if (!active)
    return (
      <Card><EmptyState icon={<Database size={32} />} title="No simulations yet">
        Create a simulation to start allocating memory in a real, bounded heap managed by the C engine.
        <div className="mt-4"><Button variant="primary" onClick={openCreate}>Create your first simulation</Button></div>
      </EmptyState></Card>
    )

  const trend = history.map((h) => ({ op: h.seq, Utilization: +(h.utilization * 100).toFixed(2), 'External fragmentation': +(h.externalFragmentation * 100).toFixed(2) }))

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{active.name}</h1>
          <p className="num text-sm text-muted">{formatBytes(active.capacity_bytes)} heap · {active.op_count} logged operations</p>
        </div>
        <Link to="/playground"><Button variant="primary"><Cpu size={14} /> Open in Playground</Button></Link>
      </div>

      <FindingsStrip sim={active} />

      {snap.isError && <ErrorState message={(snap.error as Error).message} onRetry={() => snap.refetch()} />}
      {snap.data ? <StatsPanel stats={snap.data.stats} columns="grid-cols-2 lg:grid-cols-4" /> : <Skeleton className="h-40" />}

      <Card>
        <CardHeader title="Live heap" action={<Link className="text-xs text-link hover:underline" to="/playground">Inspect blocks →</Link>} />
        <div className="space-y-2 p-4">
          {snap.data ? <HorizontalHeap snapshot={snap.data} height={64} /> : <Skeleton className="h-16" />}
          <HeapLegend />
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="Trend by operation # (this browser session)" />
          <div className="h-56 p-3" data-testid="trend">
            {trend.length < 2 ? (
              <EmptyState title="Not enough data yet">Perform at least two operations in the Playground. The trend is recorded from real operation results while this page is open; it is not stored.</EmptyState>
            ) : (
              <Suspense fallback={<Skeleton className="h-full" />}><TrendChart data={trend} /></Suspense>
            )}
          </div>
        </Card>
        <OperationHistory ops={ops.data?.items ?? []} title="Recent operations" limit={8} />
      </div>
    </div>
  )
}
