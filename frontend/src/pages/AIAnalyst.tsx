import { Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'

import { FindingsCard } from '@/components/analysis/FindingsView'
import { NarrativeCard } from '@/components/analysis/NarrativeCard'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader, EmptyState, ErrorState, Label, Select } from '@/components/ui/primitives'
import { useAIStatus, useAnalyze, useBenchDiagnostics, useBenchmarkList, useSimDiagnostics } from '@/hooks/queries'
import { useShell } from '@/pages/context'
import { BROWSER_MODE } from '@/services/api'

export default function AIAnalyst() {
  const { active } = useShell()
  const [params, setParams] = useSearchParams()
  const runId = params.get('run') ?? ''
  const mode: 'simulation' | 'benchmark' = runId ? 'benchmark' : 'simulation'
  const status = useAIStatus()
  const runs = useBenchmarkList()
  const completed = (runs.data?.items ?? []).filter((r) => r.status === 'completed')
  const simDiag = useSimDiagnostics(mode === 'simulation' ? active?.id : undefined, active?.op_count ?? 0)
  const benchDiag = useBenchDiagnostics(mode === 'benchmark' ? runId : undefined)
  const diag = mode === 'simulation' ? simDiag : benchDiag
  const analyze = useAnalyze()
  const [useAi, setUseAi] = useState(false)
  useEffect(() => { document.title = 'AI Analyst · Memora AI' }, [])
  useEffect(() => { analyze.reset() }, [mode, runId, active?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const aiAvailable = !!status.data && status.data.provider !== 'offline'
  const targetId = mode === 'simulation' ? active?.id : runId
  const selectTarget = (v: string) => (v === 'sim' ? setParams({}) : setParams({ run: v }))

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">AI Analyst</h1>
        <p className="text-sm text-muted">Findings are computed by deterministic rules from measured engine data. The narrative explains those findings; it can never add numbers of its own.</p>
      </div>

      <Card>
        <CardHeader title="What to analyse" />
        <div className="grid gap-4 p-4 pt-2 md:grid-cols-2">
          <div>
            <Label htmlFor="target">Target</Label>
            <Select id="target" value={mode === 'simulation' ? 'sim' : runId} onChange={(e) => selectTarget(e.target.value)}>
              <option value="sim">{active ? `Current simulation: ${active.name}` : 'Current simulation (none yet)'}</option>
              {completed.map((r) => <option key={r.id} value={r.id}>Benchmark: {r.workload.replaceAll('_', ' ')} · seed {r.seed}</option>)}
            </Select>
          </div>
          <div data-testid="ai-status">
            <p className="text-xs font-medium text-muted">Narrative source</p>
            {status.isError ? <p className="mt-1 text-xs text-bad">Could not read AI status; the offline narrative is still available.</p> : !status.data ? <p className="mt-1 text-xs text-muted">Checking…</p> : (
              <>
                <p className="mt-1 flex items-center gap-2 text-sm">
                  {aiAvailable ? <>{status.data.provider === 'anthropic' ? 'Claude' : 'Ollama'} · {status.data.model} <Badge tone={status.data.available ? 'ok' : 'warn'}>{status.data.available ? 'ready' : 'not reachable'}</Badge></> : <>Offline mode <Badge tone="ok">no key needed</Badge></>}
                </p>
                {!aiAvailable && <p className="mt-1 text-xs text-muted">{BROWSER_MODE ? 'This in-browser version has no AI model (an API key can never be put safely in a public web page), so the narrative is generated deterministically from the findings.' : 'No AI provider is configured on the backend, so the narrative is generated deterministically from the findings. Everything on this page works offline.'}</p>}
                {aiAvailable && status.data.provider === 'anthropic' && <p className="mt-1 text-xs text-muted">Requests use the backend's API key and may incur charges. The key is never sent to the browser.</p>}
                <label className="mt-2 flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={useAi && aiAvailable} disabled={!aiAvailable} onChange={(e) => setUseAi(e.target.checked)} />
                  Ask the AI provider for the narrative
                </label>
              </>
            )}
          </div>
        </div>
        <div className="px-4 pb-4">
          <Button variant="primary" disabled={!targetId || analyze.isPending} onClick={() => targetId && analyze.mutate({ kind: mode, id: targetId, useAi: useAi && aiAvailable })}>
            <Sparkles size={14} aria-hidden /> {analyze.isPending ? 'Generating…' : 'Generate narrative'}
          </Button>
        </div>
      </Card>

      {!targetId ? (
        <Card><EmptyState title="Nothing to analyse yet">Create a simulation (or finish a benchmark run) first. <Link className="text-link underline" to="/playground">Open the Playground</Link></EmptyState></Card>
      ) : diag.isError ? <ErrorState message={diag.error.message} onRetry={() => diag.refetch()} />
        : (
          <div className="grid gap-5 xl:grid-cols-2">
            <FindingsCard diagnostics={diag.data} loading={diag.isLoading} />
            <div className="space-y-5">
              {analyze.data ? <NarrativeCard n={analyze.data.narrative} /> : (
                <Card><EmptyState title="No narrative yet">Press “Generate narrative”. {aiAvailable ? 'Tick the box above to use the AI provider; otherwise the offline text is used.' : 'It is produced offline from the findings.'}</EmptyState></Card>
              )}
            </div>
          </div>
        )}
    </div>
  )
}
