// @vitest-environment node
// The WebAssembly build must behave exactly like the native engine. Expected values below are the ones the
// native backend returned for the same operations (a 4096-byte First Fit heap, 3 × malloc(100), free(1)).
import { Engine, headerSize, loadEngine } from '@/engine/engine'

beforeAll(async () => { await loadEngine() })

test('wasm engine reproduces the native results', () => {
  const e = new Engine(4096, 'first_fit', false)
  for (let i = 1; i <= 3; i++) expect(e.malloc(100)).toEqual([0, i])
  let s = e.stats()
  expect(headerSize()).toBe(48)
  expect(s.allocated_capacity_bytes).toBe(336)
  expect(s.free_bytes).toBe(3568)
  expect(s.block_count).toBe(4)
  expect(e.free(1)).toBe(0)
  s = e.stats()
  expect(s.free_bytes).toBe(3680)
  expect(s.free_block_count).toBe(2)
  expect(s.external_fragmentation).toBeCloseTo(0.0304347826086957, 15)
  expect(e.validate()).toEqual([true, ''])
  e.close()
})

test('error classification, snapshot and block lookup', () => {
  const e = new Engine(1024, 'first_fit', false)
  const [, a] = e.malloc(600)
  expect(e.malloc(600)[0]).toBe(-4) // OOM_CAPACITY
  expect(e.malloc(0)[0]).toBe(-2)
  expect(e.free(a)).toBe(0)
  expect(e.free(a)).toBe(-7) // double free
  expect(e.free(999)).toBe(-6)
  const [rc, id] = e.malloc(100)
  expect(rc).toBe(0)
  expect(e.block(id)[1]).toMatchObject({ alloc_id: id, requested: 100, payload_capacity: 112, status: 'allocated' })
  const snap = e.snapshot()
  expect(snap.map((b) => b.status)).toEqual(['allocated', 'free'])
  expect(snap[0]!.header_offset).toBe(0)
  expect(snap[0]!.payload_offset).toBe(48)
  e.close()
})
