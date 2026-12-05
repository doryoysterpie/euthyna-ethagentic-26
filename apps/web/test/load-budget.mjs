import { expect } from '@playwright/test'

export async function expectLoadBudget(page, baseline) {
  await page.waitForLoadState('networkidle')
  const bytes = await page.evaluate(() => {
    const entries = [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')]
      .filter(entry => new URL(entry.name).origin === location.origin)
    const scripts = entries.filter(entry => new URL(entry.name).pathname.endsWith('.js'))
    return {
      total: entries.reduce((sum, entry) => sum + entry.transferSize, 0),
      largestScript: Math.max(...scripts.map(entry => entry.encodedBodySize)),
    }
  })
  console.log('Auditor transfer bytes: ' + bytes.total + ', largest script bytes: ' + bytes.largestScript)
  expect(bytes.largestScript).toBeGreaterThan(0)
  expect(bytes.total).toBeGreaterThan(bytes.largestScript)
  expect.soft(bytes.total, 'first-load bytes').toBeLessThanOrEqual(Math.floor(baseline.total * 1.1))
  expect.soft(bytes.largestScript, 'largest script bytes').toBeLessThanOrEqual(Math.floor(baseline.largestScript * 1.1))
}
