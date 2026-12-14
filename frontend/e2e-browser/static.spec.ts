import { expect, type Page, test } from '@playwright/test'

/** The hosted demo: real browser + the C engine compiled to WebAssembly + localStorage. No server, no /api.
 *  Expected numbers are the same hand-derived values as the server journeys (48 B headers, 16 B alignment). */

async function createSim(page: Page, name: string, capacity: number, strategy = 'first_fit') {
  await page.getByRole('button', { name: /new simulation|create your first simulation/i }).first().click()
  await page.getByLabel('Name').fill(name)
  await page.getByLabel(/Heap capacity/).fill(String(capacity))
  await page.getByLabel('Allocation algorithm').selectOption(strategy)
  await page.getByRole('button', { name: 'Create simulation' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
}

async function allocate(page: Page, size: number, blocks = 1) {
  await page.getByLabel('Bytes to allocate').fill(String(size))
  await page.getByLabel('Blocks', { exact: true }).fill(String(blocks))
  await page.getByRole('button', { name: 'Allocate', exact: true }).click()
}

const stat = (page: Page, label: string) => page.getByTestId(`stat-${label}`)
const shots = process.env.SHOT_DIR ?? 'test-results'

test.beforeEach(async ({ page }) => {
  const apiCalls: string[] = []
  page.on('request', (r) => { if (r.url().includes('/api/')) apiCalls.push(r.url()) })
  page.on('pageerror', (e) => { throw e })
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  test.info().annotations.push({ type: 'api-calls', description: '0' })
  page.on('close', () => expect(apiCalls, 'the static build must never call a backend').toEqual([]))
})

test('create → allocate → inspect → free, then a reload rebuilds the heap from the stored log', async ({ page }) => {
  await expect(page.getByText(/in your browser/)).toBeVisible()
  await expect(page.getByText('No simulations yet')).toBeVisible()
  await createSim(page, 'Journey', 1024)
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 100, 3)
  await expect(page.getByTestId('block-a3')).toBeVisible()
  await expect(stat(page, 'Utilization')).toHaveText('29.3%')

  await page.getByTestId('block-a2').click()
  const insp = page.getByTestId('inspector')
  await expect(insp.getByText('Actual capacity').locator('..')).toContainText('112 B')
  await expect(insp.getByText('Starting offset').locator('..')).toContainText('208 (0x00D0)')
  await insp.getByRole('button', { name: /free allocation 2/i }).click()
  await expect(page.getByTestId('block-a2')).toHaveCount(0)
  await expect(stat(page, 'Active allocations')).toHaveText('2')
  await page.screenshot({ path: `${shots}/browser-playground.png`, fullPage: true })

  await page.reload()
  await expect(page.getByTestId('block-a1')).toBeVisible()
  await expect(page.getByTestId('block-a3')).toBeVisible()
  await expect(page.getByTestId('block-a2')).toHaveCount(0)
  await expect(stat(page, 'Active allocations')).toHaveText('2')
})

test('failures are classified: capacity vs fragmentation', async ({ page }) => {
  await createSim(page, 'Failures', 1024)
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 5000)
  await expect(page.getByTestId('failure-banner')).toContainText('oom_capacity')
  await page.getByTestId('failure-banner').getByRole('button', { name: 'Dismiss' }).click()
  await allocate(page, 100, 6)
  for (const id of [1, 3, 5]) {
    await page.getByTestId(`block-a${id}`).click()
    await page.getByTestId('inspector').getByRole('button', { name: new RegExp(`free allocation ${id}$`, 'i') }).click()
    await expect(page.getByTestId(`block-a${id}`)).toHaveCount(0)
  }
  await allocate(page, 200)
  await expect(page.getByTestId('failure-banner')).toContainText('oom_fragmented')
  await expect(stat(page, 'External fragmentation')).toHaveText('68.2%')
})

test('benchmark runs in a Web Worker, is summarised honestly, exports CSV, and the analyst explains it', async ({ page }) => {
  await page.getByRole('link', { name: 'Benchmark Lab' }).click()
  await page.getByLabel('Workload').selectOption('limited_memory')
  await page.getByLabel('Seed').fill('7')
  await page.getByLabel('Repetitions').fill('2')
  await page.getByText('Workload parameters').click()
  await page.getByLabel('Operations').fill('4000')
  await page.getByRole('button', { name: /Run benchmark/ }).click()
  await expect(page.getByTestId('bench-summary')).toBeVisible({ timeout: 45_000 })
  const table = page.getByRole('table', { name: 'Benchmark comparison' })
  for (const s of ['first_fit', 'best_fit', 'worst_fit', 'next_fit']) await expect(table.getByTestId(`row-${s}`)).toContainText('heap valid')
  await expect(page.getByText(/executed in your browser \(WebAssembly\)/)).toBeVisible()
  await expect(page.getByText(/overall winner|best overall/i)).toHaveCount(0)

  const download = page.waitForEvent('download')
  await page.getByRole('link', { name: 'CSV' }).click()
  const csv = await (await (await download).createReadStream()).toArray().then((c) => Buffer.concat(c).toString())
  const [head, ...lines] = csv.trim().split('\n')
  const cols = head!.split(',')
  expect(lines).toHaveLength(4)
  for (const line of lines) {
    const f = line.split(',')
    await expect(table.getByTestId(`row-${f[cols.indexOf('strategy')]}`).locator('td').first())
      .toContainText(Number(f[cols.indexOf('alloc_failures')]).toLocaleString('en-US'))
  }
  await page.setViewportSize({ width: 1440, height: 2600 })
  await expect(page.getByTestId('bench-charts').locator('.recharts-wrapper').last()).toBeVisible()
  await page.screenshot({ path: `${shots}/browser-benchmark.png` })

  await page.getByRole('link', { name: /Explain this run/ }).click()
  await expect(page.getByTestId('findings').locator('li[data-testid^="finding-BENCH_"]').first()).toBeVisible()
  await expect(page.getByTestId('ai-status')).toContainText('no AI model')
  await page.getByRole('button', { name: /Generate narrative/ }).click()
  await expect(page.getByTestId('narrative')).toHaveAttribute('data-source', 'offline')
})

test('learning center runs every strategy on the wasm engine', async ({ page }) => {
  await page.getByRole('link', { name: 'Learning Center' }).click()
  await page.getByRole('button', { name: 'Four strategies, one request' }).click()
  for (let i = 0; i < 8; i++) await page.getByRole('button', { name: 'Next step' }).click()
  await expect(page.getByText('step 8 / 8')).toBeVisible()
  await expect(page.getByText('malloc(90) → f')).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 1600 })
  await page.screenshot({ path: `${shots}/browser-learn.png`, fullPage: true })
})

test('settings explain where data lives, and clearing it really deletes it', async ({ page }) => {
  await createSim(page, 'To delete', 1024)
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page.getByText(/compiled to WebAssembly, running in this browser tab/)).toBeVisible()
  await page.getByRole('button', { name: 'Clear local data' }).click()
  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  await page.getByRole('link', { name: 'Overview' }).click()
  await expect(page.getByText('No simulations yet')).toBeVisible()
})
