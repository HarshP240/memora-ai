// @vitest-environment node
// The browser generator must produce exactly the Python backend's operation sequences: same seed, same ops, same hash.
import { countOps, generate, sequenceHash, WORKLOADS } from '@/local/workloads'

import { PYTHON_REFERENCE } from './pythonReference'

test.each(Object.entries(PYTHON_REFERENCE))('%s matches the Python generator', async (key, [hash, alloc, free, realloc, peak]) => {
  const [name, seed] = key.split(':') as [string, string]
  const ops = generate(WORKLOADS[name]!, Number(seed))
  const c = countOps(ops)
  expect([c.alloc, c.free, c.realloc, c.peak_logical_live_bytes]).toEqual([alloc, free, realloc, peak])
  expect(await sequenceHash(ops)).toBe(hash)
})
