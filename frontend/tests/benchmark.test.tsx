import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { benchRun, WORKLOADS } from './fixtures'
import { AppRoutes, Providers } from '@/App'
import { SummaryPanel } from '@/components/benchmark/ResultsPanel'
import { trendRows, validateForm, type WorkloadForm } from '@/utils/benchmark'

const good: WorkloadForm = { workload: 'random_alloc_free', seed: '1', repetitions: '5', capacity: '1048576', num_ops: '50000', min_size: '16', max_size: '4096', p_alloc: '50', p_free: '50', p_realloc: '0' }
const ALL = ['first_fit', 'best_fit', 'worst_fit', 'next_fit']

describe('validateForm', () => {
  it('accepts the workload defaults', () => expect(validateForm(good, ALL)).toEqual({}))
  it.each([
    [{ seed: '-1' }, 'seed'], [{ seed: '1.5' }, 'seed'], [{ seed: '' }, 'seed'], [{ repetitions: '0' }, 'repetitions'], [{ repetitions: '11' }, 'repetitions'],
    [{ num_ops: '10' }, 'num_ops'], [{ num_ops: '9999999' }, 'num_ops'], [{ capacity: '4100' }, 'capacity'], [{ capacity: '99999999999' }, 'capacity'],
    [{ min_size: '5000' }, 'max_size'], [{ max_size: '2000000' }, 'max_size'], [{ p_alloc: '0' }, 'p_alloc'], [{ p_free: '-1' }, 'p_free'], [{ p_realloc: 'abc' }, 'p_realloc'],
  ] as [Partial<WorkloadForm>, string][])('rejects %j', (over, field) => expect(validateForm({ ...good, ...over }, ALL)).toHaveProperty(field))
  it('requires a strategy', () => expect(validateForm(good, [])).toHaveProperty('strategies'))
})

describe('trendRows', () => {
  it('merges strategies by operation index and converts to percent', () => {
    const run = benchRun()
    const rows = trendRows(run.results, 'external_fragmentation')
    expect(rows).toEqual([{ op: 10, first_fit: 10, best_fit: 10 }, { op: 20, first_fit: 20, best_fit: 30 }])
  })
})

describe('SummaryPanel', () => {
  it('shows noise as "no ranking", never an overall winner, and lists caveats', () => {
    render(<SummaryPanel summary={benchRun().summary!} />)
    const row = screen.getByRole('row', { name: /Throughput/ })
    expect(within(row).getByText(/within noise: no ranking/)).toBeInTheDocument()
    expect(within(row).getByText('—')).toBeInTheDocument()                  // no leader named for a within-noise gap
    expect(screen.getByText(/No single strategy leads on every metric/)).toBeInTheDocument()
    expect(screen.getByText(/single seed/)).toBeInTheDocument()
    expect(screen.getByText(/not AI/)).toBeInTheDocument()                  // deterministic summary is labelled as such
    expect(screen.queryByText(/overall winner|best overall/i)).toBeNull()
  })
})

function mockApi(state: { runs: ReturnType<typeof benchRun>[]; created?: unknown }) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('/api/v1', '').split('?')[0]!
    const method = init?.method ?? 'GET'
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
    if (path === '/health') return json({ status: 'ok', engine_version: '0.1.0', database: 'ok', active_workers: 0 })
    if (path === '/simulations') return json([])
    if (path === '/benchmarks/workloads') return json(WORKLOADS)
    if (path === '/benchmarks' && method === 'POST') { state.created = JSON.parse(String(init!.body)); return json({ ...state.runs[0], status: 'queued', results: undefined }, 202) }
    if (path === '/benchmarks') return json({ total: state.runs.length, items: state.runs })
    const m = path.match(/^\/benchmarks\/(\w+)$/)
    if (m) { const r = state.runs.find((x) => x.id === m[1]); return r ? json(r) : json({ error: { code: 'not_found', message: 'nope' } }, 404) }
    return json({ error: { code: 'not_found', message: `unmocked ${method} ${path}` } }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const renderLab = (path = '/benchmarks') => render(
  <Providers client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></Providers>)

afterEach(() => vi.unstubAllGlobals())

describe('Benchmark Lab page', () => {
  it('shows the empty state, workload description, and sends the configured request', async () => {
    const state: { runs: ReturnType<typeof benchRun>[]; created?: unknown } = { runs: [benchRun({ status: 'running' })] }
    mockApi(state)
    const user = userEvent.setup()
    renderLab()
    expect(await screen.findByText('No run selected')).toBeInTheDocument()
    await user.selectOptions(await screen.findByLabelText('Workload'), 'limited_memory')
    expect(screen.getByTestId('workload-description')).toHaveTextContent('Demand near capacity.')
    expect(screen.getByLabelText('Heap capacity (bytes)', { selector: 'input' })).toHaveValue('262144')
    await user.clear(screen.getByLabelText('Seed')); await user.type(screen.getByLabelText('Seed'), '42')
    await user.click(screen.getByRole('button', { name: /Run benchmark/ }))
    await waitFor(() => expect(state.created).toMatchObject({ workload: 'limited_memory', seed: 42, repetitions: 5, capacity: 262144,
      strategies: ['first_fit', 'best_fit', 'worst_fit', 'next_fit'] }))
    expect(await screen.findByTestId('bench-running')).toBeInTheDocument()
  })

  it('blocks submission and explains why when the form is invalid', async () => {
    const state = { runs: [] as ReturnType<typeof benchRun>[] }
    const fetchMock = mockApi(state)
    const user = userEvent.setup()
    renderLab()
    await user.clear(await screen.findByLabelText('Repetitions')); await user.type(screen.getByLabelText('Repetitions'), '99')
    expect(screen.getByRole('alert')).toHaveTextContent(/Repetitions must be a whole number from 1 to 10/)
    expect(screen.getByRole('button', { name: /Run benchmark/ })).toBeDisabled()
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'POST')).toBe(false)
  })

  it('renders a completed run: header, summary, comparison table, export links', async () => {
    mockApi({ runs: [benchRun()] })
    renderLab('/benchmarks?run=run1')
    expect(await screen.findByTestId('bench-summary')).toBeInTheDocument()
    const table = screen.getByRole('table', { name: 'Benchmark comparison' })
    expect(within(table).getByTestId('row-first_fit')).toHaveTextContent('20.0%')
    expect(within(table).getByTestId('row-best_fit')).toHaveTextContent('30.0%')
    expect(screen.getAllByText(/heap valid · repeatable/)).toHaveLength(2)
    expect(screen.getByRole('link', { name: /CSV/ })).toHaveAttribute('href', '/api/v1/benchmarks/run1/export?format=csv')
    expect(screen.getByRole('link', { name: /JSON/ })).toHaveAttribute('href', '/api/v1/benchmarks/run1/export?format=json')
    expect(screen.getByText(/sequence abababababababab/)).toBeInTheDocument()
  })

  it('shows the failure reason for a failed run', async () => {
    mockApi({ runs: [benchRun({ status: 'failed', error: 'benchmark exceeded the 120s time limit', results: [], summary: null })] })
    renderLab('/benchmarks?run=run1')
    expect(await screen.findByTestId('bench-failed')).toHaveTextContent('time limit')
  })

  it('shows an error state when the API is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network') }))
    renderLab()
    expect(await screen.findByText(/Cannot reach the Memora API/)).toBeInTheDocument()
  })
})

describe('degenerate server responses', () => {
  it('shows an error instead of crashing when no workloads are returned', async () => {
    const f = mockApi({ runs: [] })
    f.mockImplementation(async (url: string) => {
      const path = url.replace('/api/v1', '').split('?')[0]!
      const body = path === '/benchmarks/workloads' ? [] : path === '/benchmarks' ? { total: 0, items: [] } : path === '/simulations' ? []
        : { status: 'ok', engine_version: '0.1.0', database: 'ok', active_workers: 0 }
      return new Response(JSON.stringify(body))
    })
    renderLab()
    expect(await screen.findByText('The server returned no benchmark workloads.')).toBeInTheDocument()
  })
})

describe('run list freshness', () => {
  it('refreshes the previous-runs badge when a polled run finishes', async () => {
    const running = benchRun({ status: 'running', results: [], summary: null })
    const state = { runs: [running] }
    mockApi(state)
    renderLab('/benchmarks?run=run1')
    const list = await screen.findByRole('heading', { name: 'Previous runs' })
    await waitFor(() => expect(within(list.closest('div')!.parentElement!).getByText('running')).toBeInTheDocument())
    state.runs = [benchRun()]                       // the server now reports completion
    await waitFor(() => expect(screen.getByTestId('bench-summary')).toBeInTheDocument(), { timeout: 4000 })
    await waitFor(() => expect(screen.queryByText('running')).toBeNull())
    expect(screen.getAllByText('completed').length).toBeGreaterThan(0)
  }, 10_000)
})
