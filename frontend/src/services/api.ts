import { localApi } from '@/local/localApi'
import { ApiError } from '@/services/errors'
import type { components } from '@/types/api'

export { ApiError }

/** `browser`: the static build (WebAssembly engine + localStorage, no server). Anything else: the FastAPI backend. */
export const BROWSER_MODE = import.meta.env.VITE_MEMORA_MODE === 'browser'

type S = components['schemas']
export type Simulation = S['SimulationOut']
export type OperationResult = S['OperationResult']
export type OperationItem = S['OperationOut']
export type OperationList = S['OperationList']
export type Snapshot = S['SnapshotOut']
export type HeapStats = S['HeapStats']
export type Health = S['HealthOut']
export type Strategy = S['Strategy']
export type LatencyOut = S['LatencyOut']
export type Workload = S['WorkloadOut']
export type BenchmarkRun = S['BenchmarkRunOut']
export type BenchmarkRunSummary = S['BenchmarkRunSummary']
export type BenchmarkResult = S['BenchmarkResultOut']
export type BenchmarkSummary = S['SummaryOut']
export type BenchmarkCreate = S['BenchmarkCreate']

export type Finding = S['Finding']
export type Diagnostics = S['Diagnostics']
export type SimulationDiagnostics = S['SimulationDiagnostics']
export type Narrative = S['Narrative']
export type AnalysisOut = S['AnalysisOut']
export type AIStatus = S['AIStatus']
export type ReplayOut = S['ReplayOut']
export type LearnExample = S['LearnExampleOut']
export type LearnRun = S['LearnRunOut']
export type LearnStep = S['LearnStepOut']
export type WorkloadPreview = S['WorkloadPreview']
export type ServerSettings = S['SettingsOut']

export const strategyLabel = (s: string): string => STRATEGIES.find((x) => x.value === s)?.label ?? s

export const STRATEGIES: { value: Strategy; label: string; hint: string }[] = [
  { value: 'first_fit', label: 'First Fit', hint: 'Lowest-address block that fits' },
  { value: 'best_fit', label: 'Best Fit', hint: 'Smallest block that fits' },
  { value: 'worst_fit', label: 'Worst Fit', hint: 'Largest block that fits' },
  { value: 'next_fit', label: 'Next Fit', hint: 'First Fit resuming from the last position' },
]


const BASE = '/api/v1'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(BASE + path, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the Memora API. Is the backend running on port 8000?')
  }
  if (res.status === 204) return undefined as T
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error
    throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `Request failed (${res.status})`, e?.details)
  }
  return body as T
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })

const httpApi = {
  health: () => request<Health>('/health'),
  listSimulations: () => request<Simulation[]>('/simulations'),
  getSimulation: (id: string) => request<Simulation>(`/simulations/${id}`),
  createSimulation: (b: { name: string; capacity_bytes: number; strategy: Strategy }) => post<Simulation>('/simulations', b),
  updateSimulation: (id: string, b: { name?: string; strategy?: Strategy }) =>
    request<Simulation>(`/simulations/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteSimulation: (id: string) => request<void>(`/simulations/${id}`, { method: 'DELETE' }),
  snapshot: (id: string) => request<Snapshot>(`/simulations/${id}/snapshot`),
  operations: (id: string, limit = 200, offset = 0) => // newest first: the UI shows recent activity
    request<OperationList>(`/simulations/${id}/operations?limit=${limit}&offset=${offset}&order=desc`),
  allocate: (id: string, b: { size: number; zero_fill: boolean; repeat: number }) =>
    post<{ results: OperationResult[] }>(`/simulations/${id}/allocate`, b),
  free: (id: string, allocation_id: number) => post<OperationResult>(`/simulations/${id}/free`, { allocation_id }),
  reallocate: (id: string, allocation_id: number, new_size: number) =>
    post<OperationResult>(`/simulations/${id}/reallocate`, { allocation_id, new_size }),
  reset: (id: string) => post<OperationResult>(`/simulations/${id}/reset`),
  workloads: () => request<Workload[]>('/benchmarks/workloads'),
  createBenchmark: (b: BenchmarkCreate) => post<BenchmarkRunSummary>('/benchmarks', b),
  listBenchmarks: () => request<{ total: number; items: BenchmarkRunSummary[] }>('/benchmarks?limit=50'),
  getBenchmark: (id: string) => request<BenchmarkRun>(`/benchmarks/${id}`),
  deleteBenchmark: (id: string) => request<void>(`/benchmarks/${id}`, { method: 'DELETE' }),
  aiStatus: () => request<AIStatus>('/ai/status'),
  simDiagnostics: (id: string) => request<SimulationDiagnostics>(`/simulations/${id}/diagnostics`),
  benchDiagnostics: (id: string) => request<Diagnostics>(`/benchmarks/${id}/diagnostics`),
  analyze: (target: { kind: 'simulation' | 'benchmark'; id: string }, use_ai: boolean) =>
    post<AnalysisOut>(`/${target.kind === 'simulation' ? 'simulations' : 'benchmarks'}/${target.id}/analysis`, { use_ai }),
  replay: (id: string, upto: number) => request<ReplayOut>(`/simulations/${id}/replay?upto=${upto}`),
  searchSimulations: (q: string) => request<Simulation[]>(`/simulations?q=${encodeURIComponent(q)}`),
  learnExamples: () => request<LearnExample[]>('/learn/examples'),
  learnRun: (id: string, strategy?: Strategy) =>
    post<LearnRun>(`/learn/examples/${id}/run${strategy ? `?strategy=${strategy}` : ''}`),
  workloadPreview: (key: string, seed: number, capacity: number, ops: number) =>
    request<WorkloadPreview>(`/benchmarks/workloads/${key}/preview?seed=${seed}&capacity=${capacity}&ops=${ops}`),
  settings: () => request<ServerSettings>('/settings'),
  benchmarkExportUrl: (id: string, format: 'csv' | 'json') => `${BASE}/benchmarks/${id}/export?format=${format}`,
}

/** The same surface either way, so pages and hooks never know which backend they talk to. */
export const api: typeof httpApi = BROWSER_MODE ? localApi : httpApi
