import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { snapshot } from './fixtures'
import { AppRoutes, Providers } from '@/App'
import { ApiError, api } from '@/services/api'

const SIM = { id: 's1', name: 'Demo heap', capacity_bytes: 1024, strategy: 'first_fit', op_count: 4, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }
const OPS = { total: 2, items: [
  { seq: 2, kind: 'malloc', size: 100, result_status: 'oom_fragmented', result_id: 0, created_at: '' },
  { seq: 1, kind: 'init', size: 1024, strategy: 'first_fit', result_status: 'ok', created_at: '' }] }

function mockApi(routes: Record<string, () => { status?: number; body: unknown }>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('/api/v1', '').split('?')[0]!
    const key = `${init?.method ?? 'GET'} ${path}`
    const r = routes[key]
    if (!r) return new Response(JSON.stringify({ error: { code: 'not_found', message: `unmocked ${key}` } }), { status: 404 })
    const { status = 200, body } = r()
    return new Response(JSON.stringify(body), { status })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const renderApp = (path = '/') => render(
  <Providers client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></Providers>)

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

describe('api client', () => {
  it('maps the backend error envelope to ApiError', async () => {
    mockApi({ 'GET /simulations/x': () => ({ status: 404, body: { error: { code: 'not_found', message: "Simulation 'x' not found", details: null } } }) })
    await expect(api.getSimulation('x')).rejects.toMatchObject({ status: 404, code: 'not_found', message: "Simulation 'x' not found" })
  })

  it('reports an unreachable API as status 0 with an actionable message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('failed to fetch') }))
    const err = await api.listSimulations().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(0)
    expect(err.message).toMatch(/Is the backend running/)
  })

  it('sends allocate payloads as JSON', async () => {
    const f = mockApi({ 'POST /simulations/s1/allocate': () => ({ body: { results: [] } }) })
    await api.allocate('s1', { size: 64, zero_fill: false, repeat: 2 })
    const [, init] = f.mock.calls[0]!
    expect(JSON.parse(init!.body as string)).toEqual({ size: 64, zero_fill: false, repeat: 2 })
  })
})

describe('Overview page', () => {
  const healthy = {
    'GET /health': () => ({ body: { status: 'ok', engine_version: '0.1.0', database: 'ok', active_workers: 1 } }),
    'GET /simulations': () => ({ body: [SIM] }),
    'GET /simulations/s1/snapshot': () => ({ body: snapshot() }),
    'GET /simulations/s1/operations': () => ({ body: OPS }),
  }

  it('shows real engine statistics, the live heap and recent operations', async () => {
    mockApi(healthy)
    renderApp()
    expect(await screen.findByRole('heading', { name: 'Demo heap' })).toBeInTheDocument()
    expect(await screen.findByTestId('stat-Utilization')).toHaveTextContent('19.5%')
    expect(await screen.findByTestId('block-a1')).toBeInTheDocument()
    expect(await screen.findByText('oom_fragmented')).toBeInTheDocument()
    expect(await screen.findByText('Engine 0.1.0')).toBeInTheDocument()
  })

  it('shows an empty state with a create call-to-action when there are no simulations', async () => {
    mockApi({ ...healthy, 'GET /simulations': () => ({ body: [] }) })
    renderApp()
    expect(await screen.findByText('No simulations yet')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /create your first simulation/i }))
    expect(await screen.findByRole('dialog', { name: 'New simulation' })).toBeInTheDocument()
  })

  it('shows an error state with retry when the API is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('x') }))
    renderApp()
    expect(await screen.findByRole('alert')).toHaveTextContent(/Cannot reach the Memora API/)
    await waitFor(() => expect(screen.getByText('API offline')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

describe('navigation', () => {
  it('moves between pages through the sidebar and repairs unknown routes', async () => {
    mockApi({
      'GET /health': () => ({ body: { status: 'ok', engine_version: '0.1.0', database: 'ok', active_workers: 0 } }),
      'GET /simulations': () => ({ body: [SIM] }),
      'GET /simulations/s1/snapshot': () => ({ body: snapshot() }),
      'GET /simulations/s1/operations': () => ({ body: OPS }),
    })
    renderApp()
    await userEvent.click(await screen.findByRole('link', { name: 'Memory Playground' }))
    expect(await screen.findByRole('button', { name: 'Allocate' })).toBeInTheDocument()
    expect(await screen.findByTestId('failure-banner')).toHaveTextContent('oom_fragmented') // latest op failed
    await userEvent.click(screen.getByRole('link', { name: 'Overview' }))
    expect(await screen.findByRole('heading', { name: 'Demo heap' })).toBeInTheDocument()
  })

  it('renders not-found for unknown routes', async () => {
    mockApi({ 'GET /health': () => ({ body: { status: 'ok', engine_version: '0.1.0', database: 'ok', active_workers: 0 } }), 'GET /simulations': () => ({ body: [] }) })
    renderApp('/nope')
    expect(await screen.findByText('Page not found.')).toBeInTheDocument()
  })
})
