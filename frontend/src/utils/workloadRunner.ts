import type { OperationResult, WorkloadPreview } from '@/services/api'

export type PreviewOp = WorkloadPreview['ops'][number]

/** The calls the runner needs; injected so the fairness logic is testable without a server. */
export interface Executor {
  allocate(size: number): Promise<OperationResult>
  free(allocId: number): Promise<OperationResult>
  realloc(allocId: number, size: number): Promise<OperationResult>
}

export interface RunnerState { slots: Map<number, number>; applied: number; failed: number; skipped: number }
export const newRunnerState = (): RunnerState => ({ slots: new Map(), applied: 0, failed: 0, skipped: 0 })

/**
 * Applies one logical operation. Same fairness rule as the Benchmark Lab: a failed allocation leaves its slot
 * empty, and later operations on an empty slot are skipped (and counted), never retried or redirected.
 * A failed realloc keeps the original block. Returns the last server result, or null if the op was skipped.
 */
export async function applyOp(op: PreviewOp, st: RunnerState, ex: Executor): Promise<OperationResult | null> {
  if (op.kind === 'alloc') {
    const r = await ex.allocate(op.size)
    st.applied++
    if (r.ok && r.allocation_id != null) st.slots.set(op.slot, r.allocation_id); else st.failed++
    return r
  }
  const id = st.slots.get(op.slot)
  if (id === undefined) { st.skipped++; return null }
  const r = op.kind === 'free' ? await ex.free(id) : await ex.realloc(id, op.size)
  st.applied++
  if (!r.ok) st.failed++
  else if (op.kind === 'free') st.slots.delete(op.slot)
  return r
}
