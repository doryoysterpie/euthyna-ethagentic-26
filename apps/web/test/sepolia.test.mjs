import { expect, test } from '@playwright/test'
import { prefix, serveExport } from './static-export.mjs'

test('Sepolia confirms both order fees and rejects the altered and rogue samples', async ({ playwright }) => {
  const site = await serveExport()
  let browser
  try {
    const endpoint = process.env.AUDITOR_BROWSER_WS_ENDPOINT
    browser = endpoint
      ? await playwright.chromium.connect(endpoint, { exposeNetwork: '<loopback>' })
      : await playwright.chromium.launch()
    const page = await browser.newPage({ serviceWorkers: 'block' })
    await page.goto(site.origin + prefix + '/auditor/')
    for (const [order, fee] of [
      [1, 4],
      [4, 3],
    ]) {
      const panel = page.locator(`[data-panel="order${order}"][data-evidence="order${order}.json"]`)
      await expect(panel.locator('[data-stage] .status')).toHaveText(['PASS', 'PASS', 'PASS'], {
        timeout: 45000,
      })
      await expect(panel.locator('.amount')).toHaveText(`${fee} mUSDC (RPC)`)
    }
    await expect(page.getByText('LOCAL ANVIL EVIDENCE', { exact: true })).toHaveCount(0)
    await page.getByLabel('Use re-signed verdict').check()
    const tamper = page.locator('[data-evidence="order1-beta-resigned-tamper.json"]')
    await expect(tamper.locator('[data-stage] .status')).toHaveText(['PASS', 'PASS', 'FAIL'], {
      timeout: 45000,
    })
    await expect(tamper.locator('[data-stage="3"]')).toContainText('ANCHOR_HASH_MISMATCH')
    await expect(tamper.locator('.localResult')).toHaveCount(0)
    await page.getByRole('button', { name: 'Verify rogue bundle' }).click()
    const authority = page.locator('[data-evidence="rogue-authority-bundle.json"] [data-stage="1"]')
    await expect(authority.locator('.status')).toHaveText('FAIL', { timeout: 45000 })
    await expect(authority).toContainText('UNTRUSTED_AUTHORITY')
  } finally {
    try {
      await browser?.close()
    } finally {
      await site.close()
    }
  }
})
