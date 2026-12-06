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
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("A verifiable record for AI agents at banks, exchanges and fintechs.")
    await expect(page).toHaveTitle("A verifiable record for AI agents at banks, exchanges and fintechs.")
    await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', "A verifiable record for AI agents at banks, exchanges and fintechs.")
    await expect(page.locator('.landingIntro p')).toHaveText("Euthyna records what an agent was allowed to reach, what was released to it and what it decided, and anchors that record outside the institution. An auditor can check it afterwards without access to the institution's systems. The record shows what was read, written and decided, and when. It does not show that the agent was right.")
    await expect(page.getByRole('link', { name: 'Verify the two orders on Sepolia' })).toHaveAttribute('href', prefix + '/auditor/')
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

test('the entry distinguishes the running agent from the two planned agents', async ({ page }) => {
  await page.goto(site.origin + prefix + '/')
  const section = page.locator('main section').filter({ has: page.getByRole('heading', { name: 'What this entry builds', exact: true }) })
  await expect(section.locator('p'), 'the scope must say the other two agents are not built in this entry').toContainText('are not built in this entry')
  await expect(section.locator('p')).toHaveText("One of the three planned agents runs end to end: a bank's rule-based purchasing agent, which engages an outside data provider and pays its fee in a test token on Sepolia. Every party signs its own records, the settlement is anchored on Sepolia, and the auditor checks both orders. The exchange's withdrawal-screening agent and the payment fintech's reporting agent are designed on the same record layer and are not built in this entry.")
  await expect(section.getByRole('link', { name: 'the auditor', exact: true })).toHaveAttribute('href', prefix + '/auditor/')
  expect(await page.locator('main h2').allTextContents()).toEqual(['What this entry builds', 'What happened', 'Run it yourself', 'Claim limits'])
})
