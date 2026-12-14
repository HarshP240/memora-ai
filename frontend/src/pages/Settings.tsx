import { useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/dialog'
import { Badge, Card, CardHeader, ErrorState, Skeleton } from '@/components/ui/primitives'
import { useAIStatus, useServerSettings } from '@/hooks/queries'
import { useTheme } from '@/hooks/useTheme'
import { BROWSER_MODE } from '@/services/api'
import { formatBytes } from '@/utils/format'

const LIMIT_LABELS: Record<string, string> = {
  max_heap_bytes: 'Largest heap', max_ops_per_simulation: 'Operations per simulation', max_repeat: 'Allocations per request',
  max_active_workers: 'Simultaneous engine processes', worker_timeout_s: 'Engine call timeout (s)',
  max_benchmark_ops: 'Operations per benchmark', max_benchmark_repetitions: 'Benchmark repetitions',
  max_live_engines: 'Heaps kept in memory (others are rebuilt from their log)',
}

export function clearLocalData() {
  Object.keys(localStorage).filter((k) => k.startsWith('memora.')).forEach((k) => localStorage.removeItem(k))
}

export default function SettingsPage() {
  const { theme, setTheme } = useTheme()
  const server = useServerSettings()
  const ai = useAIStatus()
  const [confirm, setConfirm] = useState(false)
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <h1 className="text-xl font-semibold">Settings</h1>
      <Card className="p-4">
        <CardHeader title="Appearance" />
        <fieldset className="flex gap-4">
          <legend className="sr-only">Theme</legend>
          {(['dark', 'light'] as const).map((t) => (
            <label key={t} className="flex items-center gap-2 text-sm">
              <input type="radio" name="theme" checked={theme === t} onChange={() => setTheme(t)} /> {t === 'dark' ? 'Dark' : 'Light'}
            </label>
          ))}
        </fieldset>
      </Card>
      <Card className="p-4">
        <CardHeader title={BROWSER_MODE ? 'Limits' : 'Server limits'} action={<Badge>read-only</Badge>} />
        {server.isError && <ErrorState message={(server.error as Error).message} onRetry={() => server.refetch()} />}
        {server.isPending && <Skeleton className="h-24" />}
        {server.data && (
          <>
            <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
              {Object.entries(server.data.limits).map(([k, v]) => (
                <div key={k} className="contents"><dt className="text-muted">{LIMIT_LABELS[k] ?? k}</dt><dd className="font-mono">{k === 'max_heap_bytes' ? formatBytes(Number(v)) : v}</dd></div>
              ))}
            </dl>
            <p className="mt-3 text-xs text-muted">{BROWSER_MODE
              ? `Engine ${server.data.engine_version} compiled to WebAssembly, running in this browser tab. Data is kept in this browser's storage; nothing is sent to a server.`
              : `API ${server.data.api_version} · engine ${server.data.engine_version} · database ${server.data.database}. Limits are set by the server operator through environment variables.`}</p>
          </>
        )}
      </Card>
      <Card className="p-4">
        <CardHeader title="AI provider" action={<Badge>read-only</Badge>} />
        {ai.data && <p className="text-sm">Provider: <b>{ai.data.provider}</b> · {ai.data.available ? 'available' : 'not available'}.</p>}
        <p className="mt-2 text-xs text-muted">{BROWSER_MODE
          ? 'This in-browser version uses only the offline deterministic narrative. AI providers need the self-hosted backend, where the API key stays on the server.'
          : 'API keys are never entered in the browser. Configure them on the backend through environment variables; the app works fully offline without one.'}</p>
      </Card>
      <Card className="p-4">
        <CardHeader title="Data stored in this browser" />
        <p className="mb-3 text-sm text-muted">{BROWSER_MODE
          ? 'Theme, sidebar state, and every simulation and benchmark run you created. In this version they exist only in this browser.'
          : 'Theme, sidebar state, the active simulation and session charts. Simulations themselves live on the server and are not affected.'}</p>
        <Button variant="danger" onClick={() => setConfirm(true)}>Clear local data</Button>
      </Card>
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Clear local data?" description={BROWSER_MODE ? 'Deletes every simulation and benchmark run stored in this browser, and resets the theme. This cannot be undone.' : 'Resets the theme and forgets which simulation was active. Server data is kept.'} confirmLabel="Clear"
        onConfirm={() => { clearLocalData(); toast.success('Local data cleared'); window.location.reload() }} />
    </div>
  )
}
