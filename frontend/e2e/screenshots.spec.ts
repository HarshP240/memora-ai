import { expect, test } from '@playwright/test'

// Regenerates the README images from the REAL running app. Skipped in normal runs: SCREENSHOTS=1 npm run e2e -- screenshots
test.skip(!process.env.SCREENSHOTS, 'only when SCREENSHOTS=1')
const OUT = '../docs/images'

test('capture README screenshots', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  const sim = await (await page.request.post('/api/v1/simulations', { data: { name: 'Fragmentation demo', capacity_bytes: 2048, strategy: 'first_fit' } })).json()
  const ids: number[] = []
  for (let i = 0; i < 8; i++) ids.push((await (await page.request.post(`/api/v1/simulations/${sim.id}/allocate`, { data: { size: 100 + 20 * i } })).json()).results[0].allocation_id)
  for (const i of [1, 3, 5]) await page.request.post(`/api/v1/simulations/${sim.id}/free`, { data: { allocation_id: ids[i] } })
  await page.request.post(`/api/v1/simulations/${sim.id}/allocate`, { data: { size: 400 } })
  await page.addInitScript((id) => localStorage.setItem('memora.activeSim', id), sim.id)

  await page.goto('/playground'); await page.waitForLoadState('networkidle')
  await page.screenshot({ path: `${OUT}/playground.png` })

  const run = await (await page.request.post('/api/v1/benchmarks', { data: { workload: 'fragmentation_stress', seed: 42, num_ops: 5000, repetitions: 3 } })).json()
  for (let i = 0; i < 60; i++) {
    const r = await (await page.request.get(`/api/v1/benchmarks/${run.id}`)).json()
    if (r.status === 'completed') break
    await page.waitForTimeout(1000)
  }
  await page.goto('/benchmarks'); await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: /fragmentation stress.*seed 42/ }).first().click()
  await expect(page.getByText('No run selected')).toBeHidden()
  await page.waitForTimeout(1500) // let the charts finish animating
  await page.screenshot({ path: `${OUT}/benchmark-lab.png`, fullPage: true })

  await page.goto('/analyst'); await page.waitForLoadState('networkidle')
  await expect(page.getByRole('heading', { name: /AI Analyst/i }).first()).toBeVisible()
  await page.screenshot({ path: `${OUT}/ai-analyst.png`, fullPage: true })

  await page.goto('/learn'); await page.getByRole('button', { name: 'Four strategies, one request' }).click()
  for (let i = 0; i < 8; i++) await page.getByRole('button', { name: 'Next step' }).click()
  await page.waitForLoadState('networkidle')
  await page.screenshot({ path: `${OUT}/learning-center.png`, fullPage: true })
})
