// The in-browser backend (src/local) must give the same deterministic answers as the native backend, and keep
// the backend's guarantees: op log as source of truth, verified replay, error classification, honest summaries.
import { _dropAllEnginesForTests, localApi } from '@/local/localApi'
import { runBenchmark, type BenchConfig } from '@/local/runner'
import { exampleById } from '@/local/learn'
import { EXAMPLES } from '@/local/examples'
import { ApiError } from '@/services/errors'

import { PYTHON_BENCH } from './pythonBench'

beforeEach(() => localStorage.clear())

test('simulation lifecycle matches the native backend and survives a reload via the op log', async () => {
  const sim = await localApi.createSimulation({ name: 'smoke', capacity_bytes: 4096, strategy: 'first_fit' })
  const { results } = await localApi.allocate(sim.id, { size: 100, zero_fill: false, repeat: 3 })
  expect(results.map((r) => r.allocation_id)).toEqual([1, 2, 3])
  const freed = await localApi.free(sim.id, 1)
  expect(freed.stats.free_bytes).toBe(3680) // same numbers as the native FastAPI smoke test
  expect(freed.stats.external_fragmentation).toBeCloseTo(0.0304347826086957, 15)
  expect((await localApi.free(sim.id, 1)).status).toBe('double_free')

  // Timing differs per run by nature; everything else must be rebuilt exactly.
  const noTiming = ({ stats: { total_time_ns: _t, ops_per_second: _o, ...stats }, ...snap }: Awaited<ReturnType<typeof localApi.snapshot>>) => ({ ...snap, stats })
  const before = noTiming(await localApi.snapshot(sim.id))
  _dropAllEnginesForTests() // simulate a page reload: the heap must be rebuilt from the stored log
  expect(noTiming(await localApi.snapshot(sim.id))).toEqual(before)
  expect((await localApi.getSimulation(sim.id)).op_count).toBe(6)
  const ops = await localApi.operations(sim.id)
  expect(ops.items.map((o) => o.kind)).toEqual(['free', 'free', 'malloc', 'malloc', 'malloc', 'init'])

  const replay = await localApi.replay(sim.id, 4) // after the 3rd malloc
  expect(replay.snapshot.stats.active_allocations).toBe(3)
  expect((await localApi.snapshot(sim.id)).stats.active_allocations).toBe(2) // live heap untouched
})

test('a tampered log is detected on replay instead of silently producing a different heap', async () => {
  const sim = await localApi.createSimulation({ name: 't', capacity_bytes: 1024, strategy: 'first_fit' })
  await localApi.allocate(sim.id, { size: 100, zero_fill: false, repeat: 1 })
  const key = `memora.local.v1.ops.${sim.id}`
  const log = JSON.parse(localStorage.getItem(key)!)
  log[1].result_id = 99
  localStorage.setItem(key, JSON.stringify(log))
  _dropAllEnginesForTests()
  await expect(localApi.snapshot(sim.id)).rejects.toMatchObject({ code: 'replay_divergence' })
})

test('validation errors use the API error envelope', async () => {
  await expect(localApi.createSimulation({ name: 'x', capacity_bytes: 100, strategy: 'first_fit' })).rejects.toBeInstanceOf(ApiError)
  await expect(localApi.createSimulation({ name: 'x', capacity_bytes: 1 << 30, strategy: 'first_fit' })).rejects.toMatchObject({ code: 'limit_exceeded' })
  await expect(localApi.getSimulation('nope')).rejects.toMatchObject({ status: 404 })
})

test('diagnostics classify fragmentation failures and the narrative is labelled offline', async () => {
  const sim = await localApi.createSimulation({ name: 'frag', capacity_bytes: 1280, strategy: 'first_fit' })
  await localApi.allocate(sim.id, { size: 100, zero_fill: false, repeat: 8 })
  for (const id of [2, 4, 6]) await localApi.free(sim.id, id)
  expect((await localApi.allocate(sim.id, { size: 300, zero_fill: false, repeat: 1 })).results[0]!.status).toBe('oom_fragmented')
  const out = await localApi.analyze({ kind: 'simulation', id: sim.id }, true)
  expect(out.diagnostics.findings.map((f) => f.id)).toContain('FRAGMENTATION_FAILURES')
  expect(out.narrative.provider_used).toBe('offline')
})

test.each(EXAMPLES.map((e) => e.id))('learning example %s meets every documented expectation', async (id) => {
  const ex = exampleById(id)!
  const run = await localApi.learnRun(id)
  ex.steps.forEach((step, i) => {
    const frame = run.steps[i + 1]!
    for (const [k, v] of Object.entries(step.expect)) {
      if (k === 'status') expect(frame.status, `${id} step ${i + 1}`).toBe(v)
      else if (k.startsWith('stats.')) expect((frame.snapshot.stats as Record<string, number>)[k.slice(6)], `${id} step ${i + 1} ${k}`).toBe(v)
    }
  })
})

test.each(Object.keys(PYTHON_BENCH))('benchmark %s: deterministic results equal the native engine', async (wl) => {
  const ref = PYTHON_BENCH[wl]!
  const out = await runBenchmark(ref.cfg as unknown as BenchConfig)
  expect(out.sequence_hash).toBe(ref.hash)
  out.results.forEach((r, i) => {
    const want = ref.results[i]!
    expect(r.strategy).toBe(want.strategy)
    expect(r.heap_valid).toBe(true)
    expect(r.deterministic_consistent).toBe(true)
    expect(r.skipped).toBe(want.skipped)
    for (const [k, v] of Object.entries(want.metrics)) expect(r.metrics[k], `${wl}/${r.strategy}.${k}`).toBeCloseTo(v, 12)
    expect(r.trend).toEqual(want.trend)
  })
}, 60_000)

test('benchmark through the API completes, is summarised honestly and exports', async () => {
  const run = await localApi.createBenchmark({ workload: 'limited_memory', seed: 7, repetitions: 1, warmups: 0, num_ops: 500, capacity: 16384, max_size: 4096 })
  let got = await localApi.getBenchmark(run.id)
  for (let i = 0; i < 200 && (got.status === 'queued' || got.status === 'running'); i++) {
    await new Promise((r) => setTimeout(r, 25))
    got = await localApi.getBenchmark(run.id)
  }
  expect(got.status).toBe('completed')
  expect(got.summary!.caveats.join(' ')).toMatch(/Very few operations/)
  expect(got.summary!.notes.join(' ')).not.toMatch(/overall/i)
  const diag = await localApi.benchDiagnostics(run.id)
  expect(diag.findings.length).toBeGreaterThan(0)
}, 30_000)
