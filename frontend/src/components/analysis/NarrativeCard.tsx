import { Bot, FileText, ShieldCheck } from 'lucide-react'

import { Badge, Card, CardHeader } from '@/components/ui/primitives'
import type { Narrative } from '@/services/api'

/** AI-generated and deterministic text are labelled differently on purpose: a reader must always know which one they are reading. */
export function NarrativeCard({ n }: { n: Narrative }) {
  const ai = n.provider_used !== 'offline'
  const a = n.analysis
  return (
    <Card data-testid="narrative" data-source={n.provider_used}>
      <CardHeader title={<span className="flex items-center gap-2">{ai ? <Bot size={14} aria-hidden /> : <FileText size={14} aria-hidden />}Narrative</span>}
        action={ai ? <Badge tone="info">AI-generated</Badge> : <Badge tone="neutral">Not AI</Badge>} />
      <div className="space-y-3 p-4 pt-2 text-sm">
        <p className="text-xs text-muted" data-testid="narrative-label">{n.label}</p>
        {n.status === 'fallback' && (
          <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs" data-testid="narrative-fallback">{n.fallback_reason}</p>
        )}
        {n.grounding_checked && (
          <p className="flex items-center gap-1 text-xs text-success"><ShieldCheck size={14} aria-hidden /> Every number in this text was checked against the measured data; text that failed the check would have been replaced.</p>
        )}
        <p>{a.summary}</p>
        {a.finding_notes.length > 0 && (
          <ul className="space-y-2">
            {a.finding_notes.map((x) => (
              <li key={x.finding_id}><code className="num mr-1 text-[10px] text-muted">{x.finding_id}</code>{x.explanation}</li>
            ))}
          </ul>
        )}
        {a.suggestions.length > 0 && (
          <div><h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Suggestions</h3>
            <ul className="list-disc space-y-1 pl-5">{a.suggestions.map((s) => <li key={s}>{s}</li>)}</ul></div>
        )}
        {a.limitations && <p className="text-xs text-muted">{a.limitations}</p>}
      </div>
    </Card>
  )
}
