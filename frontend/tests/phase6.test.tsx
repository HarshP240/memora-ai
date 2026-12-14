import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { snapshot } from './fixtures'
import { AppRoutes, Providers } from '@/App'
import { clearLocalData } from '@/pages/Settings'
import type { OperationResult } from '@/services/api'
import { applyOp, newRunnerState, type Executor } from '@/utils/workloadRunner'

const SIM = { id: 's1', name: 'Demo heap', capacity_bytes: 1024, strategy: 'first_fit', op_count: 5, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }
const OP = { seq: 3, kind: 'malloc', size: 100, result_status: 'ok', created_at: '' }

function mockApi(routes: Record<string, (url: string) => unknown>) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('/api/v1', '').split('?')[0]!
    const r = routes[`${init?.method ?? 'GET'} ${path}`]
    if (!r) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'unmocked' } }), { status: 404 })
    const body = r(url)
    return body === undefined ? new Response(null, { status: 204 }) : new Response(JSON.stringify(body), { status: 200 })
  })
  vi.stubGlobal('fetch', f)
  return f
}
const renderApp = (path: string) => render(
  <Providers client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></Providers>)
const base = { 'GET /health': () => ({ status: 'ok', engine_version: '0.1.0', database: 'ok', active_workers: 0 }), 'GET /simulations': () => [SIM] }

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

const res = (ok: boolean, id: number | null = 1): OperationResult => ({ ok, allocation_id: id, seq: 1, kind: 'malloc', message: '', stats: {} } as unknown as OperationResult)
function executor(allocOk: boolean[]): Executor & { freed: number[] } {
  const q = [...allocOk]
  const e = { freed: [] as number[],
    allocate: async () => { const ok = q.shift() ?? true; return res(ok, ok ? 10 + e.freed.length + q.length : 0) },
    free: async (id: number) => { e.freed.push(id); return res(true, id) },
    realloc: async (id: number) => res(true, id) }
  return e
}

describe('workload runner fairness', () => {
  it('a failed allocation leaves its slot empty and later ops on it are skipped, not retried', async () => {
    const st = newRunnerState(); const ex = executor([false])
    await applyOp({ kind: 'alloc', slot: 0, size: 64 }, st, ex)
    const r = await applyOp({ kind: 'free', slot: 0, size: 0 }, st, ex)
    await applyOp({ kind: 'realloc', slot: 0, size: 9 }, st, ex)
    expect(r).toBeNull()
    expect(ex.freed).toEqual([])
    expect(st).toMatchObject({ applied: 1, failed: 1, skipped: 2 })
  })
  it('maps slots to allocation ids and forgets a slot once freed', async () => {
    const st = newRunnerState(); const ex = executor([true])
    await applyOp({ kind: 'alloc', slot: 7, size: 64 }, st, ex)
    const id = st.slots.get(7)!
    await applyOp({ kind: 'free', slot: 7, size: 0 }, st, ex)
    await applyOp({ kind: 'free', slot: 7, size: 0 }, st, ex)   // second free of the same slot is skipped: no double free is sent
    expect(ex.freed).toEqual([id])
    expect(st.skipped).toBe(1)
  })
})

describe('History page', () => {
  it('searches by name through the server and replays a chosen operation read-only', async () => {
    const user = userEvent.setup()
    const f = mockApi({ ...base, 'GET /simulations/s1/replay': (u) => ({ upto: Number(new URL(u, 'http://x').searchParams.get('upto')), total: 5, operation: OP, snapshot: snapshot() }) })
    renderApp('/history')
    expect(await screen.findByRole('cell', { name: /Demo heap/ })).toBeInTheDocument()
    await user.type(screen.getByLabelText('Search by name'), 'demo')
    await waitFor(() => expect(f.mock.calls.some(([u]) => String(u).includes('q=demo'))).toBe(true))
    await user.click(screen.getByRole('button', { name: 'Replay Demo heap' }))
    expect(await screen.findByTestId('replay-op')).toHaveTextContent('#3')
    expect(screen.getByText('Read-only')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Previous operation' }))
    await waitFor(() => expect(f.mock.calls.some(([u]) => String(u).endsWith('upto=4'))).toBe(true))
    expect(f.mock.calls.every(([, i]) => !i || (i.method ?? 'GET') === 'GET')).toBe(true)   // replaying never mutates
  })

  it('deletes only after confirmation', async () => {
    const user = userEvent.setup()
    const f = mockApi({ ...base, 'DELETE /simulations/s1': () => undefined })
    renderApp('/history')
    await user.click(await screen.findByRole('button', { name: 'Delete Demo heap' }))
    expect(f.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(f.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(true))
  })
})

describe('Learning Center', () => {
  it('lists examples and steps through a server-run scenario', async () => {
    const user = userEvent.setup()
    const step = (i: number) => ({ index: i, label: `Step label ${i}`, explanation: `Explain ${i}`, op: 'malloc(1)', ok: true, status: 'ok', message: 'Succeeded.', alloc_id: null, snapshot: snapshot() })
    mockApi({ ...base,
      'GET /learn/examples': () => [{ id: 'splitting', title: 'Splitting a free block', concept: 'c', summary: 's', capacity_bytes: 1024, default_strategy: 'first_fit', steps: 2, compare_strategies: false }],
      'POST /learn/examples/splitting/run': () => ({ example_id: 'splitting', strategy: 'first_fit', capacity_bytes: 1024, steps: [step(0), step(1), step(2)] }) })
    renderApp('/learn')
    expect(await screen.findByText('step 0 / 2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next step' }))
    expect(screen.getByText('Explain 1')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next step' }))
    expect(screen.getByRole('button', { name: 'Next step' })).toBeDisabled()
  })
})

describe('Settings page', () => {
  it('shows server limits read-only and offers no key entry', async () => {
    mockApi({ ...base,
      'GET /settings': () => ({ engine_version: '0.1.0', api_version: '0.1.0', database: 'sqlite', ai_provider: 'offline', limits: { max_heap_bytes: 67108864, max_repeat: 100 } }),
      'GET /ai/status': () => ({ provider: 'offline', available: true, offline_always_available: true, model: null, detail: '' }) })
    renderApp('/settings')
    expect(await screen.findByText('Largest heap')).toBeInTheDocument()
    expect(screen.getByText('64.0 MiB')).toBeInTheDocument()
    expect(screen.queryByLabelText(/api key/i)).toBeNull()
    expect(screen.getByText(/never entered in the browser/)).toBeInTheDocument()
  })
  it('theme choice persists and clear removes only memora keys', async () => {
    const user = userEvent.setup()
    mockApi({ ...base, 'GET /settings': () => ({ engine_version: '1', api_version: '1', database: 'sqlite', ai_provider: 'offline', limits: {} }),
      'GET /ai/status': () => ({ provider: 'offline', available: true, offline_always_available: true, model: null, detail: '' }) })
    renderApp('/settings')
    await user.click(await screen.findByLabelText('Light'))
    expect(localStorage.getItem('memora.theme')).toBe('light')
    expect(document.documentElement.classList.contains('light')).toBe(true)
    localStorage.setItem('other.key', 'keep')
    clearLocalData()
    expect(localStorage.getItem('memora.theme')).toBeNull()
    expect(localStorage.getItem('other.key')).toBe('keep')
  })
})
