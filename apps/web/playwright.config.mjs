import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './test',
  testMatch: 'auditor.test.mjs',
  outputDir: '.local/browser-results',
  workers: 1,
  timeout: 60000,
  projects: ['chromium', 'firefox', 'webkit'].map((browserName) => ({
    name: browserName,
    use: { browserName },
  })),
})
