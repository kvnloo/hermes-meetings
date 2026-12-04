import { defineConfig } from '@playwright/test'

const PAGE_PORT = 4317
const RELAY_PORT = 7447
export default defineConfig({
  testDir: 'test/e2e',
  timeout: 90_000,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PAGE_PORT}`,
    browserName: 'chromium',
    headless: true,
    launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
  },
  webServer: {
    command: `node test/e2e/build.mjs && node test/e2e/serve.mjs`,
    url: `http://127.0.0.1:${PAGE_PORT}/index.html`,
    env: { PAGE_PORT: String(PAGE_PORT), RELAY_PORT: String(RELAY_PORT) },
    reuseExistingServer: false,
    timeout: 60_000,
  },
  metadata: { relay: `ws://127.0.0.1:${RELAY_PORT}` },
})
