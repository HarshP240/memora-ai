import { useSyncExternalStore } from 'react'

import type { HeapStats } from '@/services/api'

/** Per-operation stats captured from real operation results during this browser session (not persisted). */
export interface HistoryPoint { seq: number; utilization: number; externalFragmentation: number; internalFragmentation: number; failures: number }

const data = new Map<string, HistoryPoint[]>()
const listeners = new Set<() => void>()
const EMPTY: HistoryPoint[] = []

export function recordStats(simId: string, seq: number, s: HeapStats): void {
  const prev = data.get(simId) ?? []
  const last = prev[prev.length - 1]
  if (last && last.seq >= seq) return
  data.set(simId, [...prev.slice(-499), {
    seq, utilization: s.memory_utilization, externalFragmentation: s.external_fragmentation,
    internalFragmentation: s.internal_fragmentation_ratio, failures: s.alloc_failures,
  }])
  listeners.forEach((l) => l())
}

export function clearStats(simId: string): void {
  data.delete(simId)
  listeners.forEach((l) => l())
}

export function useStatsHistory(simId: string | undefined): HistoryPoint[] {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
    () => (simId ? data.get(simId) ?? EMPTY : EMPTY),
  )
}
