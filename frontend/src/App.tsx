import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { lazy, Suspense } from 'react'
import { Link, Route, Routes } from 'react-router-dom'
import { Toaster } from 'sonner'

import { Layout } from '@/components/Layout'
import { TooltipProvider } from '@/components/ui/tooltip'
import Overview from '@/pages/Overview'
import Playground from '@/pages/Playground'

const AIAnalyst = lazy(() => import('@/pages/AIAnalyst'))
const History = lazy(() => import('@/pages/History'))
const Learn = lazy(() => import('@/pages/Learn'))
const SettingsPage = lazy(() => import('@/pages/Settings'))
const BenchmarkLab = lazy(() => import('@/pages/BenchmarkLab'))

export const makeQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, retry: 1 } } })

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="playground" element={<Playground />} />
        <Route path="analyst" element={<Suspense fallback={<div role="status" className="p-6 text-sm text-muted">Loading…</div>}><AIAnalyst /></Suspense>} />
        <Route path="benchmarks" element={<Suspense fallback={<div role="status" className="p-6 text-sm text-muted">Loading…</div>}><BenchmarkLab /></Suspense>} />
        <Route path="history" element={<Suspense fallback={<div role="status" className="p-6 text-sm text-muted">Loading…</div>}><History /></Suspense>} />
        <Route path="learn" element={<Suspense fallback={<div role="status" className="p-6 text-sm text-muted">Loading…</div>}><Learn /></Suspense>} />
        <Route path="settings" element={<Suspense fallback={<div role="status" className="p-6 text-sm text-muted">Loading…</div>}><SettingsPage /></Suspense>} />
        <Route path="*" element={<div className="p-8 text-center"><p className="mb-2">Page not found.</p><Link className="text-link underline" to="/">Back to Overview</Link></div>} />
      </Route>
    </Routes>
  )
}

export function Providers({ client, children }: { client: QueryClient; children: React.ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={200}>{children}</TooltipProvider>
      <Toaster position="bottom-right" toastOptions={{ style: { background: 'var(--card)', color: 'var(--fg)', border: '1px solid var(--border)' } }} />
    </QueryClientProvider>
  )
}
