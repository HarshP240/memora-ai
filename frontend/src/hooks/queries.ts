import { useEffect } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { api, ApiError, type OperationResult } from '@/services/api'
import { clearStats, recordStats } from '@/utils/statsHistory'

export const keys = {
  health: ['health'] as const,
  sims: ['simulations'] as const,
  snapshot: (id: string) => ['sim', id, 'snapshot'] as const,
  ops: (id: string) => ['sim', id, 'operations'] as const,
}

export const useHealth = () =>
  useQuery({ queryKey: keys.health, queryFn: api.health, refetchInterval: 15_000, retry: false })

export const useSimulations = () => useQuery({ queryKey: keys.sims, queryFn: api.listSimulations })

export const useSnapshot = (id: string | undefined) =>
  useQuery({
    queryKey: keys.snapshot(id ?? ''), queryFn: () => api.snapshot(id!), enabled: !!id,
    placeholderData: keepPreviousData, refetchOnWindowFocus: false,
  })

export const useOperations = (id: string | undefined, limit = 200) =>
  useQuery({
    queryKey: [...keys.ops(id ?? ''), limit], queryFn: () => api.operations(id!, limit), enabled: !!id,
    placeholderData: keepPreviousData, refetchOnWindowFocus: false,
  })

/** All heap-changing mutations share this: record real stats, refresh heap + log, surface failures. */
function useHeapMutation<V>(simId: string | undefined, fn: (id: string, v: V) => Promise<OperationResult[]>) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (v: V) => fn(simId!, v),
    onSuccess: async (results) => {
      for (const r of results) recordStats(simId!, r.seq, r.stats)
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.snapshot(simId!) }),
        qc.invalidateQueries({ queryKey: keys.ops(simId!) }),
        qc.invalidateQueries({ queryKey: keys.sims }),
      ])
      const bad = results.filter((r) => !r.ok)
      if (bad.length) toast.error(bad[0]!.message, { description: bad.length > 1 ? `${bad.length} of ${results.length} operations failed` : undefined })
    },
    onError: (e: Error) => toast.error(e instanceof ApiError ? e.message : 'Unexpected error'),
  })
}

export const useAllocate = (id?: string) =>
  useHeapMutation(id, async (sid, v: { size: number; zero_fill: boolean; repeat: number }) => (await api.allocate(sid, v)).results)
export const useFree = (id?: string) => useHeapMutation(id, async (sid, v: number) => [await api.free(sid, v)])
export const useRealloc = (id?: string) =>
  useHeapMutation(id, async (sid, v: { id: number; size: number }) => [await api.reallocate(sid, v.id, v.size)])
export const useReset = (id?: string) =>
  useHeapMutation(id, async (sid, _v: void) => {
    const r = await api.reset(sid)
    clearStats(sid) // engine counters restart at 0, so the session trend restarts too
    return [r]
  })

export function useCreateSimulation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: api.createSimulation,
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.sims }),
    onError: (e: Error) => toast.error(e.message),
  })
}

export function useUpdateSimulation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (v: { id: string; name?: string; strategy?: import('@/services/api').Strategy }) => api.updateSimulation(v.id, v),
    onSuccess: (_d, v) => Promise.all([qc.invalidateQueries({ queryKey: keys.sims }), qc.invalidateQueries({ queryKey: ['sim', v.id] })]),
    onError: (e: Error) => toast.error(e.message),
  })
}

export function useDeleteSimulation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: api.deleteSimulation,
    onSuccess: (_d, id) => { clearStats(id); return qc.invalidateQueries({ queryKey: keys.sims }) },
    onError: (e: Error) => toast.error(e.message),
  })
}

// ---------------------------------------------------------------- benchmarks
export const benchKeys = {
  workloads: ['benchmarks', 'workloads'] as const,
  list: ['benchmarks', 'list'] as const,
  run: (id: string) => ['benchmarks', 'run', id] as const,
}

export const useWorkloads = () => useQuery({ queryKey: benchKeys.workloads, queryFn: api.workloads, staleTime: Infinity })

export const useBenchmarkList = () => useQuery({ queryKey: benchKeys.list, queryFn: api.listBenchmarks })

/** Polls once a second while the run is queued/running, then stops: results never change after completion.
 *  When the status changes, the run list is refreshed so its badge never goes stale. */
export function useBenchmarkRun(id: string | undefined) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: benchKeys.run(id ?? ''), queryFn: () => api.getBenchmark(id!), enabled: !!id,
    refetchInterval: (query) => (query.state.data && (query.state.data.status === 'queued' || query.state.data.status === 'running') ? 1000 : false),
  })
  const status = q.data?.status
  useEffect(() => {
    if (status) void qc.invalidateQueries({ queryKey: benchKeys.list })
  }, [status, qc])
  return q
}

export function useCreateBenchmark(onCreated: (id: string) => void) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: api.createBenchmark,
    onSuccess: async (run) => {
      await qc.invalidateQueries({ queryKey: benchKeys.list })
      onCreated(run.id)
    },
    onError: (e: Error) => toast.error(e.message),
  })
}

export function useDeleteBenchmark() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: api.deleteBenchmark,
    onSuccess: () => qc.invalidateQueries({ queryKey: benchKeys.list }),
    onError: (e: Error) => toast.error(e.message),
  })
}

// ---------------------------------------------------------------- diagnostics + AI
export const aiKeys = {
  status: ['ai', 'status'] as const,
  diag: (kind: string, id: string, version: number | string) => ['diagnostics', kind, id, version] as const,
}

export const useAIStatus = () => useQuery({ queryKey: aiKeys.status, queryFn: api.aiStatus, retry: false, staleTime: 30_000 })

/** Deterministic findings are free (no AI call), so they are fetched automatically. `version` (the op count)
 *  makes them refresh when the heap changes. */
export const useSimDiagnostics = (id: string | undefined, version: number) =>
  useQuery({ queryKey: aiKeys.diag('simulation', id ?? '', version), queryFn: () => api.simDiagnostics(id!), enabled: !!id, refetchOnWindowFocus: false })

export const useBenchDiagnostics = (id: string | undefined) =>
  useQuery({ queryKey: aiKeys.diag('benchmark', id ?? '', 0), queryFn: () => api.benchDiagnostics(id!), enabled: !!id, refetchOnWindowFocus: false })

/** The narrative is only requested on an explicit click: an AI call can cost money, so it is never automatic. */
export const useAnalyze = () =>
  useMutation({
    mutationFn: (v: { kind: 'simulation' | 'benchmark'; id: string; useAi: boolean }) => api.analyze({ kind: v.kind, id: v.id }, v.useAi),
    onError: (e: Error) => toast.error(e.message),
  })

export const useSimSearch = (q: string) =>
  useQuery({ queryKey: ['simulations', 'search', q], queryFn: () => api.searchSimulations(q), placeholderData: keepPreviousData })

export const useReplay = (id: string | undefined, upto: number | undefined) =>
  useQuery({
    queryKey: ['sim', id, 'replay', upto], queryFn: () => api.replay(id!, upto!), enabled: !!id && !!upto,
    placeholderData: keepPreviousData, refetchOnWindowFocus: false, staleTime: Infinity, // history is immutable
  })

export const useLearnExamples = () => useQuery({ queryKey: ['learn'], queryFn: api.learnExamples, staleTime: Infinity })
export const useLearnRun = (id: string | undefined, strategy?: string) =>
  useQuery({ queryKey: ['learn', id, strategy], queryFn: () => api.learnRun(id!, strategy as never), enabled: !!id, staleTime: Infinity })
export const useServerSettings = () => useQuery({ queryKey: ['settings'], queryFn: api.settings })
