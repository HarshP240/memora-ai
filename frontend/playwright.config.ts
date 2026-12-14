import { defineConfig } from '@playwright/test'

// Starts a REAL backend (fresh temp SQLite DB) and the Vite dev server, then drives a real browser.
// executablePath: the sandbox ships its own Chromium; elsewhere run `npx playwright install chromium` and drop this line.
const DB = process.env.E2E_DB ?? `/tmp/memora-e2e-${process.pid}.db`
const PY = process.env.PYTHON ?? '../.venv/bin/python'

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM, args: ['--no-sandbox'] } : { args: ['--no-sandbox'] },
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: `${PY} -m uvicorn app.main:app_factory --factory --port 8000 --log-level warning`,
      cwd: '../backend', port: 8000, reuseExistingServer: false, timeout: 30_000,
      env: { MEMORA_DATABASE_URL: `sqlite:///${DB}`, MEMORA_LOG_LEVEL: 'WARNING' },
    },
    { command: 'npm run dev -- --host 127.0.0.1', port: 5173, reuseExistingServer: false, timeout: 30_000 },
  ],
})
