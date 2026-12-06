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
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('A settlement layer for agents that pay for things.')
    await expect(page).toHaveTitle('A settlement layer for agents that pay for things.')
    await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', 'A settlement layer for agents that pay for things.')
    await expect(page.getByText("A business sets its agent's limits. Sellers see only the customer data they need. A contract on Ethereum pays only when every signed record agrees, and anyone can check the payment afterwards.", { exact: true })).toBeVisible()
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

test('Where it fits names the test keys and tokens before the settlements', async ({ page }) => {
  await page.goto(site.origin + prefix + '/')
  const section = page.locator('main section').filter({ has: page.getByRole('heading', { name: 'Where it fits', exact: true }) })
  await expect(section, 'Where it fits is missing').toBeVisible()
  await expect(section.locator('p'), 'Where it fits must name the test keys and test tokens').toHaveText('In this demo the business is a bank, but the roles are keys, not institutions. An exchange, a fintech or a payments company whose agent buys from outside providers fits the same way. It runs on Sepolia with test keys and test tokens.')
  expect(await page.locator('main h2').allTextContents()).toEqual(['Where it fits', 'What happened', 'Run it yourself', 'Claim limits'])
})
