import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'

const PAGES = ['/', '/playground', '/benchmarks', '/analyst', '/history', '/learn', '/settings']

async function seed(page: Page) {
  const sim = await (await page.request.post('/api/v1/simulations', { data: { name: 'P6 heap', capacity_bytes: 2048, strategy: 'first_fit' } })).json()
  for (const size of [100, 200, 100]) await page.request.post(`/api/v1/simulations/${sim.id}/allocate`, { data: { size } })
  return sim.id as string
}

test.describe.configure({ mode: 'serial' })
let simId = ''
test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: 'http://127.0.0.1:5173' })
  simId = await seed(page)
  await page.close()
})
test.beforeEach(async ({ page }) => { await page.addInitScript((id) => localStorage.setItem('memora.activeSim', id), simId) })

for (const theme of ['dark', 'light'] as const) {
  test(`axe: no WCAG A/AA violations on any page (${theme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('memora.theme', t), theme)
    for (const path of PAGES) {
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      const summary = results.violations.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0]?.target.join(' ')} — ${v.help}`)
      expect.soft(summary, `${theme} ${path}`).toEqual([])
    }
  })
}

test('history: replay slider shows an earlier heap and changes nothing', async ({ page }) => {
  await page.goto('/history')
  await page.getByRole('button', { name: 'Replay P6 heap' }).click()
  await expect(page.getByTestId('replay-op')).toContainText('#4')   // init + 3 allocations
  await page.getByRole('button', { name: 'Previous operation' }).click()
  await expect(page.getByTestId('replay-op')).toContainText('#3')
  await expect(page.getByText('op 3 / 4')).toBeVisible()
  const sim = await (await page.request.get(`/api/v1/simulations/${simId}`)).json()
  expect(sim.op_count).toBe(4)
})

test('learning: strategy comparison renders four real heaps', async ({ page }) => {
  await page.goto('/learn')
  await page.getByRole('button', { name: 'Four strategies, one request' }).click()
  for (const s of ['first_fit', 'best_fit', 'worst_fit', 'next_fit']) await expect(page.getByTestId(`compare-${s}`)).toBeVisible()
  for (let i = 0; i < 8; i++) await page.getByRole('button', { name: 'Next step' }).click()
  await expect(page.getByText('step 8 / 8')).toBeVisible()
})

test('playground: workload runner applies the seeded workload to the heap', async ({ page }) => {
  await page.goto('/playground')
  await page.getByLabel('Operations (≤ 200)').fill('10')
  await page.getByRole('button', { name: 'Load workload' }).click()
  await expect(page.getByTestId('runner-progress')).toContainText('0 / 10')
  await page.getByLabel('Speed').selectOption({ label: 'Fast (20/s)' })
  await page.getByRole('button', { name: 'Play' }).click()
  await expect(page.getByTestId('runner-progress')).toContainText('10 / 10', { timeout: 10_000 })
  const sim = await (await page.request.get(`/api/v1/simulations/${simId}`)).json()
  expect(sim.op_count).toBe(14)   // 4 earlier + 10 applied; skipped ops are never sent
})

test('mobile 390px: no horizontal page overflow on any page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  for (const path of PAGES) {
    await page.goto(path)
    await page.waitForLoadState('networkidle')
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect.soft(over, `${path} overflows by ${over}px`).toBeLessThanOrEqual(0)
    await page.screenshot({ path: `/tmp/claude-0/s/809110267585/scratchpad/m${path.replace(/\//g, '_') || '_root'}.png` })
  }
})
