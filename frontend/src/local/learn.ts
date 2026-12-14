/** Port of backend/app/services/learn_service.py: runs a fixed teaching script on a throw-away engine. */
import { Engine, STATUS_NAMES, type StrategyName } from '@/engine/engine'
import type { LearnExample, LearnRun, LearnStep } from '@/services/api'

import { EXAMPLES } from './examples'

export interface LearnExampleData {
  id: string; title: string; concept: string; summary: string; capacity: number; strategy: string; compare_strategies: boolean
  steps: { op: (string | number)[]; label: string; explanation: string; expect: Record<string, string | number> }[]
}

const MESSAGES: Record<string, string> = {
  ok: 'Succeeded.', oom_capacity: 'Out of memory: the request is larger than all free memory.',
  oom_fragmented: 'Out of memory: enough free memory in total, but no single block is large enough.',
  double_free: 'Double free detected; the heap was not changed.', invalid_id: 'Unknown allocation id.',
}
const describe = (op: (string | number)[]) =>
  op[0] === 'm' ? `malloc(${op[2]}) → ${op[1]}` : op[0] === 'f' ? `free(${op[1]})` : `realloc(${op[1]}, ${op[2]})`

export const catalog = (): LearnExample[] => EXAMPLES.map((e) => ({
  id: e.id, title: e.title, concept: e.concept, summary: e.summary, capacity_bytes: e.capacity,
  default_strategy: e.strategy, steps: e.steps.length, compare_strategies: e.compare_strategies,
}))

export const exampleById = (id: string) => EXAMPLES.find((e) => e.id === id)

function frame(index: number, label: string, explanation: string, op: string, status: string, e: Engine): LearnStep {
  const st = e.stats()
  return { index, label, explanation, op, ok: status === 'ok', status, message: index === 0 ? '' : MESSAGES[status] ?? status,
    alloc_id: null, snapshot: { capacity_bytes: st.capacity_bytes!, header_bytes_per_block: st.header_bytes_per_block!,
      blocks: e.snapshot(), stats: st as LearnStep['snapshot']['stats'] } }
}

/** Deterministic, so callers may cache by (example, strategy). Caller must have awaited loadEngine(). */
export function runExample(ex: LearnExampleData, strategy: StrategyName): LearnRun & { names: Record<string, number> } {
  const e = new Engine(ex.capacity, strategy)
  const ids: Record<string, number> = {}
  try {
    const steps = [frame(0, 'Empty heap', 'The arena starts as one big free block.', '—', 'ok', e)]
    ex.steps.forEach((st, i) => {
      const [kind, name, size] = st.op as [string, string, number]
      let rc: number
      if (kind === 'm') {
        const [r, id] = e.malloc(size)
        rc = r
        if (r === 0) ids[name] = id
      } else if (kind === 'f') rc = e.free(ids[name]!)
      else rc = e.realloc(ids[name]!, size)
      const status = STATUS_NAMES[rc] ?? String(rc)
      steps.push({ ...frame(i + 1, st.label, st.explanation, describe(st.op), status, e), alloc_id: ids[name] ?? null })
    })
    return { example_id: ex.id, strategy, capacity_bytes: ex.capacity, steps, names: ids }
  } finally {
    e.close()
  }
}
