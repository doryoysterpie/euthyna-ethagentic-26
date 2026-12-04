import { defineConfig } from '@playwright/test'

const projects = ['chromium', 'firefox', 'webkit'].map((browserName) => ({
  name: browserName,
  testMatch: 'auditor.test.mjs',
  use: { browserName },
}))

if (process.env.SEPOLIA_LIVE === '1') {
  projects.push({ name: 'sepolia-live', testMatch: 'sepolia.test.mjs', use: { browserName: 'chromium' } })
}

export default defineConfig({
  testDir: './test',
  outputDir: '.local/browser-results',
  workers: 1,
  timeout: 180000,
  projects,
})
