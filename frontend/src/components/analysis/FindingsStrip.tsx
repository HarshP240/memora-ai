import { AlertTriangle, CircleAlert } from 'lucide-react'
import { Link } from 'react-router-dom'

import { useSimDiagnostics } from '@/hooks/queries'
import type { Simulation } from '@/services/api'

/** Overview alert strip: only warning/critical rule findings, each straight from the deterministic engine. */
export function FindingsStrip({ sim }: { sim: Simulation }) {
  const q = useSimDiagnostics(sim.id, sim.op_count)
  const important = q.data?.findings.filter((f) => f.severity !== 'info') ?? []
  if (!important.length) return null
  return (
    <section aria-label="Diagnostic alerts" data-testid="alerts" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <ul className="space-y-1">
        {important.slice(0, 3).map((f) => {
          const Icon = f.severity === 'critical' ? CircleAlert : AlertTriangle
          return <li key={f.id} className="flex items-center gap-2"><Icon size={14} aria-hidden className={f.severity === 'critical' ? 'text-bad' : 'text-warning'} /><span className="sr-only">{f.severity}: </span>{f.title}</li>
        })}
      </ul>
      <Link className="mt-2 inline-block text-xs text-link hover:underline" to="/analyst">{important.length > 3 ? `${important.length - 3} more · ` : ''}See evidence in the AI Analyst →</Link>
    </section>
  )
}
