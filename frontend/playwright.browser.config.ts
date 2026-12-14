import { defineConfig } from '@playwright/test'

// Drives the STATIC browser-only build (npm run build:browser): no backend at all. The C engine runs as WebAssembly
// inside the page and data lives in localStorage, exactly as a visitor of the hosted demo would use it.
export default defineConfig({
  testDir: 'e2e-browser',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4180',
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM, args: ['--no-sandbox'] } : { args: ['--no-sandbox'] },
    screenshot: 'only-on-failure',
  },
  webServer: { command: 'npx vite preview --outDir dist-browser --port 4180 --strictPort --host 127.0.0.1', port: 4180, reuseExistingServer: true, timeout: 30_000 },
})
