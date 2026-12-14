import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useState } from 'react'

import { HorizontalHeap, Legend } from '@/components/HeapViews'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader, ErrorState, Skeleton } from '@/components/ui/primitives'
import { useLearnExamples, useLearnRun } from '@/hooks/queries'
import { STRATEGIES, strategyLabel, type LearnExample } from '@/services/api'
import { cn } from '@/utils/cn'

const GLOSSARY: [string, string][] = [
  ['Header (metadata)', 'Bookkeeping stored inside the arena in front of every block: its size, state and the link to the previous block. It counts as overhead, not as usable memory.'],
  ['Split', 'When the chosen free block is larger than the request, the front becomes the allocation and the remainder stays free.'],
  ['Coalesce', 'Merging a freed block with a free neighbour so small holes become one larger block.'],
  ['Internal fragmentation', 'Bytes inside an allocated block that were not requested (alignment rounding).'],
  ['External fragmentation', 'Free memory broken into pieces. Measured here as 1 − largest free block ÷ total free bytes.'],
  ['OOM_CAPACITY vs OOM_FRAGMENTED', 'Capacity: less free memory than requested. Fragmented: enough free memory in total, but no single block is big enough.'],
]

function Walkthrough({ ex }: { ex: LearnExample }) {
  const [step, setStep] = useState(0)
  const strategies = ex.compare_strategies ? STRATEGIES.map((s) => s.value) : [ex.default_strategy as (typeof STRATEGIES)[number]['value']]
  const runs = [useLearnRun(ex.id, strategies[0]), useLearnRun(ex.compare_strategies ? ex.id : undefined, strategies[1]),
    useLearnRun(ex.compare_strategies ? ex.id : undefined, strategies[2]), useLearnRun(ex.compare_strategies ? ex.id : undefined, strategies[3])]
  const main = runs[0]!
  if (main.isError) return <ErrorState message={(main.error as Error).message} onRetry={() => main.refetch()} />
  if (!main.data) return <Skeleton className="h-48" />
  const last = main.data.steps.length - 1
  const cur = main.data.steps[Math.min(step, last)]!
  return (
    <Card className="p-4" data-testid="walkthrough">
      <CardHeader title={ex.title} action={<Badge tone="info">{ex.concept}</Badge>} />
      <p className="mb-3 text-sm text-muted">{ex.summary}</p>
      <div className="mb-3 flex items-center gap-2">
        <Button size="icon" variant="secondary" aria-label="Previous step" disabled={step <= 0} onClick={() => setStep(step - 1)}><ChevronLeft size={16} /></Button>
        <span className="font-mono text-xs" aria-live="polite">step {step} / {last}</span>
        <Button size="icon" variant="secondary" aria-label="Next step" disabled={step >= last} onClick={() => setStep(step + 1)}><ChevronRight size={16} /></Button>
      </div>
      <h3 className="font-medium">{cur.label} <span className="ml-2 font-mono text-xs text-muted">{cur.op}</span></h3>
      {cur.explanation && <p className="mt-1 text-sm">{cur.explanation}</p>}
      <p className="mt-1 text-sm"><Badge tone={cur.ok ? 'ok' : 'bad'}>{cur.status}</Badge> <span className="text-muted">{cur.message}</span></p>
      <div className={cn('mt-3 grid gap-3', ex.compare_strategies && 'md:grid-cols-2')}>
        {ex.compare_strategies
          ? runs.map((r, i) => {
              const f = r.data?.steps[Math.min(step, last)]
              return (
                <div key={strategies[i]} data-testid={`compare-${strategies[i]}`}>
                  <p className="mb-1 text-xs font-medium">{strategyLabel(strategies[i]!)}</p>
                  {f ? <HorizontalHeap snapshot={f.snapshot} height={64} /> : <Skeleton className="h-16" />}
                </div>
              )
            })
          : <HorizontalHeap snapshot={cur.snapshot} />}
      </div>
      <div className="mt-2"><Legend showFail={false} /></div>
    </Card>
  )
}

export default function Learn() {
  const list = useLearnExamples()
  const [id, setId] = useState<string | null>(null)
  const sel = list.data?.find((e) => e.id === id) ?? list.data?.[0]
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Learning Center</h1>
        <p className="text-sm text-muted">Fixed, step-by-step scenarios. Each heap picture comes from the real allocator, not an animation.</p>
      </div>
      {list.isError && <ErrorState message={(list.error as Error).message} onRetry={() => list.refetch()} />}
      {list.isPending && <Skeleton className="h-48" />}
      {list.data && sel && (
        <div className="grid gap-4 lg:grid-cols-[16rem_1fr]">
          <nav aria-label="Examples"><ul className="space-y-1">
            {list.data.map((e) => (
              <li key={e.id}><button type="button" aria-current={e.id === sel.id ? 'true' : undefined} onClick={() => setId(e.id)}
                className={cn('w-full rounded-md px-3 py-2 text-left text-sm', e.id === sel.id ? 'bg-primary/15 text-fg' : 'text-muted hover:bg-card2 hover:text-fg')}>{e.title}</button></li>
            ))}
          </ul></nav>
          <Walkthrough key={sel.id} ex={sel} />
        </div>
      )}
      <Card className="p-4">
        <CardHeader title="Glossary" />
        <dl className="grid gap-x-6 gap-y-3 md:grid-cols-2">
          {GLOSSARY.map(([t, d]) => (<div key={t}><dt className="text-sm font-medium">{t}</dt><dd className="text-sm text-muted">{d}</dd></div>))}
        </dl>
      </Card>
    </div>
  )
}
