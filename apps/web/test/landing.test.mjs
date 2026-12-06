import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { prefix, serveExport } from './static-export.mjs'

if (process.env.AUDITOR_BROWSER_WS_ENDPOINT) {
  test.use({ connectOptions: { wsEndpoint: process.env.AUDITOR_BROWSER_WS_ENDPOINT, exposeNetwork: '<loopback>' } })
}

let site
test.beforeAll(async () => { site = await serveExport() })
test.afterAll(async () => { await site?.close() })

test('the home page links to the auditor and fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme })
    await page.goto(site.origin + prefix + '/')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Euthyna')
    await expect(page.getByRole('link', { name: 'Verify the two Sepolia settlements' })).toHaveAttribute('href', prefix + '/auditor/')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
  }
})

test('each order links to its published Sepolia transaction', async ({ page }) => {
  const settlements = JSON.parse(await readFile('public/evidence/settlements.json', 'utf8'))
  await page.goto(site.origin + prefix + '/')
  for (const order of [1, 4]) {
    await expect(page.getByRole('link', { name: 'Order #' + order + ' transaction' }))
      .toHaveAttribute('href', 'https://sepolia.etherscan.io/tx/' + settlements['order' + order + '.json'])
  }
})
