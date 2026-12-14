import { expect, type Page, test } from '@playwright/test'

/** Real browser + real FastAPI backend + real C engine. Expected numbers are hand-derived (48 B headers, 16 B alignment). */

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

test.beforeEach(async ({ page }) => { await page.goto('/') })

test('empty state → create → allocate → inspect → free', async ({ page }) => {
  await expect(page.getByText('No simulations yet')).toBeVisible()
  await createSim(page, 'Journey', 1024)
  await expect(page.getByRole('heading', { name: 'Journey' })).toBeVisible()
  await expect(stat(page, 'Active allocations')).toHaveText('0')

  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 100, 3)
  await expect(page.getByTestId('block-a3')).toBeVisible()
  await expect(stat(page, 'Active allocations')).toHaveText('3')
  await expect(stat(page, 'Utilization')).toHaveText('29.3%') // 300 / 1024

  await page.getByTestId('block-a2').click()
  const insp = page.getByTestId('inspector')
  await expect(insp.getByText('Allocation ID').locator('..')).toContainText('2')
  await expect(insp.getByText('Requested size').locator('..')).toContainText('100 B')
  await expect(insp.getByText('Actual capacity').locator('..')).toContainText('112 B')
  await expect(insp.getByText('Starting offset').locator('..')).toContainText('208 (0x00D0)')
  await expect(insp.getByText('Ending offset').locator('..')).toContainText('320 (0x0140)')
  await expect(insp.getByText('Internal fragmentation').locator('..')).toContainText('12 B')

  await insp.getByRole('button', { name: /free allocation 2/i }).click()
  await expect(page.getByTestId('block-a2')).toHaveCount(0)
  await expect(stat(page, 'Active allocations')).toHaveText('2')
  await expect(page.getByTestId('inspector')).toContainText('No block selected') // selection cleared, not dangling
})

test('failures are explained: capacity vs fragmentation', async ({ page }) => {
  await createSim(page, 'Failures', 1024)
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 5000)
  const banner = page.getByTestId('failure-banner')
  await expect(banner).toContainText('oom_capacity')
  await expect(banner).toContainText('capacity problem')
  await banner.getByRole('button', { name: 'Dismiss' }).click()
  await expect(banner).toBeHidden()

  await allocate(page, 100, 6) // 6 × 160 B: ids 1..6, 16 B tail
  for (const id of [1, 3, 5]) {
    await page.getByTestId(`block-a${id}`).click()
    await page.getByTestId('inspector').getByRole('button', { name: new RegExp(`free allocation ${id}$`, 'i') }).click()
    await expect(page.getByTestId(`block-a${id}`)).toHaveCount(0)
  }
  await allocate(page, 200)
  await expect(page.getByTestId('failure-banner')).toContainText('oom_fragmented')
  await expect(page.getByTestId('failure-banner')).toContainText('external fragmentation')
  await expect(stat(page, 'External fragmentation')).toHaveText('68.2%') // 1 - 112/352
})

test('all four views reflect the same heap', async ({ page }) => {
  await createSim(page, 'Views', 4096, 'best_fit')
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 64, 4)
  await expect(page.getByTestId('block-a4')).toBeVisible()

  await page.getByRole('tab', { name: 'Table' }).click()
  await expect(page.getByTestId('row-a1')).toContainText('allocated')
  await expect(page.getByRole('table', { name: 'All heap blocks in address order' }).locator('tbody tr')).toHaveCount(5) // 4 allocations + free tail
  await page.getByTestId('row-a3').click()
  await expect(page.getByTestId('inspector')).toContainText('#3')

  await page.getByRole('tab', { name: 'Grid' }).click()
  await expect(page.getByTestId('heap-grid').locator('[data-kind="used"]').first()).toBeVisible()
  await expect(page.getByTestId('heap-grid').locator('[data-kind="free"]').first()).toBeVisible()

  await page.getByRole('tab', { name: 'Timeline' }).click()
  await expect(page.getByTestId('timeline').locator('li')).toHaveCount(5) // init + 4 mallocs

  await page.getByRole('tab', { name: 'Horizontal' }).click()
  await page.getByLabel('Zoom').fill('8')
  await expect(page.getByTestId('block-a1')).toBeVisible()
})

test('state survives a reload (restored from the persisted log) and reset needs confirmation', async ({ page }) => {
  await createSim(page, 'Persist', 2048)
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 300, 2)
  await expect(page.getByTestId('block-a2')).toBeVisible()
  await page.reload()
  await expect(page.getByTestId('block-a2')).toBeVisible()
  await expect(stat(page, 'Active allocations')).toHaveText('2')

  await page.getByRole('button', { name: 'Reset heap' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('block-a2')).toBeVisible()
  await page.getByRole('button', { name: 'Reset heap' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Reset heap' }).click()
  await expect(page.getByTestId('block-a2')).toHaveCount(0)
  await expect(stat(page, 'Active allocations')).toHaveText('0')
})

test('API outage is shown, not hidden', async ({ page }) => {
  await page.route('**/api/v1/**', (r) => r.abort())
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('API offline')
  await expect(page.getByRole('alert')).toContainText(/Cannot reach the Memora API/)
})

test('theme toggle and collapsible sidebar work', async ({ page }) => {
  await page.getByRole('button', { name: /switch to light theme/i }).click()
  await expect(page.locator('html')).toHaveClass(/light/)
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible()
})

test('visual check screenshot (for human review, not a deliverable)', async ({ page }) => {
  await createSim(page, 'Shot', 4096, 'first_fit')
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  for (const s of [100, 300, 40, 700, 60, 200]) await allocate(page, s)
  await expect(page.getByTestId('block-a6')).toBeVisible()
  for (const id of [2, 4]) { await page.getByTestId(`block-a${id}`).click(); await page.getByTestId('inspector').getByRole('button', { name: new RegExp(`free allocation ${id}$`, 'i') }).click() }
  await page.getByTestId('block-a3').click()
  await page.setViewportSize({ width: 1440, height: 900 })
  const dir = process.env.SHOT_DIR ?? 'test-results'
  await page.screenshot({ path: `${dir}/playground.png`, fullPage: true })
  await page.getByRole('link', { name: 'Overview' }).click()
  await expect(page.getByTestId('trend').locator('.recharts-wrapper')).toBeVisible() // trend drawn from real op results
  await page.screenshot({ path: `${dir}/overview.png`, fullPage: true })
  await page.getByRole('button', { name: /switch to light theme/i }).click()
  await page.screenshot({ path: `${dir}/overview-light.png`, fullPage: true })
})

test('benchmark: configure → run on the real engine → results agree with the CSV export → delete', async ({ page }) => {
  await page.getByRole('link', { name: 'Benchmark Lab' }).click()
  await expect(page.getByText('No run selected')).toBeVisible()

  await page.getByLabel('Workload').selectOption('limited_memory')
  await page.getByLabel('Seed').fill('7')
  await page.getByLabel('Repetitions').fill('2')
  await page.getByText('Workload parameters').click()
  await page.getByLabel('Operations').fill('4000')

  // invalid input disables the button and explains why
  await page.getByLabel('Repetitions').fill('99')
  await expect(page.getByRole('alert').first()).toContainText(/Repetitions must be/)
  await expect(page.getByRole('button', { name: /Run benchmark/ })).toBeDisabled()
  await page.getByLabel('Repetitions').fill('2')

  await page.getByRole('button', { name: /Run benchmark/ }).click()
  await expect(page.getByTestId('bench-summary')).toBeVisible({ timeout: 30_000 })
  await expect(page).toHaveURL(/run=/)

  const table = page.getByRole('table', { name: 'Benchmark comparison' })
  for (const s of ['first_fit', 'best_fit', 'worst_fit', 'next_fit']) await expect(table.getByTestId(`row-${s}`)).toContainText('heap valid')
  await expect(page.getByText(/not AI/)).toBeVisible()
  await expect(page.getByText('Caveats')).toBeVisible()
  await expect(page.getByTestId('bench-charts').locator('.recharts-wrapper')).toHaveCount(6)
  await expect(page.getByText(/overall winner|best overall/i)).toHaveCount(0)

  // cross-check: the failure count shown in the UI equals the CSV the API exports for the same run
  const runId = new URL(page.url()).searchParams.get('run')!
  const csv = await (await page.request.get(`/api/v1/benchmarks/${runId}/export?format=csv`)).text()
  const [head, ...lines] = csv.trim().split('\n')
  const col = head!.split(',').indexOf('alloc_failures')
  const strat = head!.split(',').indexOf('strategy')
  expect(lines).toHaveLength(4)
  for (const line of lines) {
    const f = line.split(',')
    await expect(table.getByTestId(`row-${f[strat]}`).locator('td').first()).toContainText(Number(f[col]).toLocaleString('en-US'))
  }
  await page.setViewportSize({ width: 1440, height: 2600 }) // the app scrolls inside its own container, so make the viewport tall
  await expect(page.getByTestId('bench-charts').locator('.recharts-wrapper').last()).toBeVisible()
  await page.screenshot({ path: `${process.env.SHOT_DIR ?? 'test-results'}/benchmark.png` })

  await page.getByRole('button', { name: /Delete run limited memory seed 7/ }).click()
  await expect(page.getByText('No runs yet.')).toBeVisible()
})

test('diagnostics: fragmented heap → Overview alert → AI Analyst findings match live stats → offline narrative is labelled', async ({ page }) => {
  await createSim(page, 'Frag', 8192)
  await page.getByRole('link', { name: 'Memory Playground' }).click()
  await allocate(page, 100, 20)
  await allocate(page, 100, 20)
  await allocate(page, 100, 10)                                    // 50 blocks of 160 B (48 B header + 112 B) fill 8000 of 8192 bytes
  await expect(page.getByTestId('block-a50')).toBeVisible()
  for (let id = 2; id <= 50; id += 2) {                              // free every other block → checkerboard
    await page.getByTestId(`block-a${id}`).click()
    await page.getByTestId('inspector').getByRole('button', { name: new RegExp(`free allocation ${id}$`, 'i') }).click()
    await expect(page.getByTestId(`block-a${id}`)).toHaveCount(0)
  }
  await allocate(page, 500)                                          // no hole fits: OOM_FRAGMENTED

  await page.getByRole('link', { name: 'Overview' }).click()
  const alerts = page.getByTestId('alerts')
  await expect(alerts).toContainText('Allocations failed because of fragmentation')
  await alerts.getByRole('link', { name: /AI Analyst/ }).click()

  await expect(page.getByTestId('ai-status')).toContainText('Offline mode')
  await expect(page.getByLabel(/Ask the AI provider/)).toBeDisabled()
  const finding = page.getByTestId('finding-FRAGMENTATION_FAILURES')
  await expect(finding).toBeVisible()
  // cross-check a displayed evidence value against the live API
  const sims = await (await page.request.get('/api/v1/simulations')).json()
  const stats = await (await page.request.get(`/api/v1/simulations/${sims[0].id}/stats`)).json()
  await expect(finding.getByText('largest_free_block').locator('xpath=following-sibling::dd')).toContainText(`${stats.largest_free_block} B`)
  await expect(finding.getByText('alloc_fail_fragmented').locator('xpath=following-sibling::dd')).toHaveText(String(stats.alloc_fail_fragmented))
  await expect(page.getByTestId('finding-CAPACITY_FAILURES')).toHaveCount(0)

  await expect(page.getByTestId('narrative')).toHaveCount(0)         // nothing generated until asked
  await page.getByRole('button', { name: /Generate narrative/ }).click()
  const n = page.getByTestId('narrative')
  await expect(n).toHaveAttribute('data-source', 'offline')
  await expect(n.getByText('Not AI')).toBeVisible()
  await expect(n).toContainText('FRAGMENTATION_FAILURES')
  await page.setViewportSize({ width: 1440, height: 1500 })
  await page.screenshot({ path: `${process.env.SHOT_DIR ?? 'test-results'}/analyst.png` })
})

test('benchmark run → "Explain this run" → analyst shows benchmark findings', async ({ page }) => {
  await page.getByRole('link', { name: 'Benchmark Lab' }).click()
  await page.getByLabel('Workload').selectOption('limited_memory')
  await page.getByLabel('Repetitions').fill('2')
  await page.getByText('Workload parameters').click()
  await page.getByLabel('Operations').fill('3000')
  await page.getByRole('button', { name: /Run benchmark/ }).click()
  await expect(page.getByTestId('bench-summary')).toBeVisible({ timeout: 30_000 })
  await page.getByRole('link', { name: /Explain this run/ }).click()
  await expect(page).toHaveURL(/analyst\?run=/)
  await expect(page.getByTestId('findings')).toBeVisible()
  await expect(page.getByTestId('findings').locator('li[data-testid^="finding-BENCH_"]').first()).toBeVisible()
  await page.getByRole('button', { name: /Generate narrative/ }).click()
  await expect(page.getByTestId('narrative')).toHaveAttribute('data-source', 'offline')
  await expect(page.getByText(/overall winner|best overall/i)).toHaveCount(0)
})
