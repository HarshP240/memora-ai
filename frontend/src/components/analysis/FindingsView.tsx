import { AlertTriangle, CircleAlert, Info } from 'lucide-react'

import { Badge, Card, CardHeader } from '@/components/ui/primitives'
import type { Diagnostics, Finding } from '@/services/api'
import { formatBytes, int, pct } from '@/utils/format'

const SEV = {
  critical: { tone: 'bad', icon: CircleAlert, label: 'Critical' },
  warning: { tone: 'warn', icon: AlertTriangle, label: 'Warning' },
  info: { tone: 'info', icon: Info, label: 'Info' },
} as const

export function formatEvidence(e: Finding['evidence'][number]): string {
  if (typeof e.value === 'string') return e.value
  if (e.unit === 'ratio') return pct(e.value)
  if (e.unit === 'bytes') return `${int(e.value)} B${e.value >= 1024 ? ` (${formatBytes(e.value)})` : ''}`
  return Number.isInteger(e.value) ? int(e.value) : e.value.toFixed(2)
}

export function FindingCard({ f }: { f: Finding }) {
  const sev = SEV[f.severity]
  const Icon = sev.icon
  return (
    <li className="rounded-md border border-border p-3" data-testid={`finding-${f.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={sev.tone}><Icon size={12} aria-hidden className="mr-1 inline" />{sev.label}</Badge>
        <h3 className="font-medium">{f.title}</h3>
        <code className="num ml-auto text-[10px] text-muted">{f.id}</code>
      </div>
      <p className="mt-2 text-sm">{f.explanation}</p>
      <dl className="num mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2" aria-label={`Evidence for ${f.title}`}>
        {f.evidence.map((e) => (
          <div key={e.metric} className="flex justify-between gap-3 border-t border-border/60 pt-1">
            <dt className="text-muted">{e.metric}</dt><dd>{formatEvidence(e)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs"><span className="font-medium">What to try: </span><span className="text-muted">{f.recommendation}</span></p>
    </li>
  )
}

export function FindingsCard({ diagnostics, loading }: { diagnostics?: Diagnostics; loading?: boolean }) {
  return (
    <Card data-testid="findings">
      <CardHeader title={<span>Findings <span className="text-xs font-normal text-muted">(computed by rules from measured data · not AI)</span></span>} />
      <div className="p-4 pt-2">
        {loading && !diagnostics ? <p className="text-sm text-muted">Computing…</p> : (
          <ul className="space-y-3">{diagnostics?.findings.map((f) => <FindingCard key={f.id} f={f} />)}</ul>
        )}
        {diagnostics && diagnostics.hole_histogram.some((b) => b.count > 0) && (
          <div className="mt-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Free-hole sizes</h3>
            <table className="num w-full text-left text-xs" aria-label="Free hole size distribution">
              <thead className="text-muted"><tr><th className="py-1">Hole payload size</th><th>Holes</th><th>Total bytes</th></tr></thead>
              <tbody>
                {diagnostics.hole_histogram.map((b) => (
                  <tr key={b.label} className="border-t border-border"><th scope="row" className="py-1 font-normal">{b.label}</th><td>{int(b.count)}</td><td>{int(b.total_bytes)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  )
}
