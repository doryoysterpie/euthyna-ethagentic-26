import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { expectLoadBudget } from './load-budget.mjs'
import { assertRequests, logRequests, prefix, serveExport } from './static-export.mjs'

test('Sepolia confirms both order fees and rejects the altered and rogue samples', async ({ playwright }) => {
  const site = await serveExport()
  let browser
  try {
    const endpoint = process.env.AUDITOR_BROWSER_WS_ENDPOINT
    browser = endpoint
      ? await playwright.chromium.connect(endpoint, { exposeNetwork: '<loopback>' })
      : await playwright.chromium.launch()
    const page = await browser.newPage({ serviceWorkers: 'block' })
    const urls = JSON.parse(await readFile('out/evidence/rpc.json', 'utf8')).map((url) => new URL(url).href)
    const requests = []
    logRequests(page.context(), requests)
    await page.goto(site.origin + prefix + '/auditor/')
    for (const [order, fee] of [
      [1, '4'],
      [4, '3'],
    ]) {
      const panel = page.locator(`[data-panel="order${order}"][data-evidence="order${order}.json"]`)
      await expect(panel.locator('[data-stage] .status')).toHaveText(['PASS', 'PASS', 'PASS'], {
        timeout: 45000,
      })
      await expect(panel.locator('.amount')).toHaveText(`${fee} mUSDC (RPC)`)
    }
    await expectLoadBudget(page, { total: 833742, largestScript: 318797 })
    await expect(page.locator('#manifest')).toContainText('0xD1a4Cf045f90eAA3880AA8Dcd29b14A217C739Bf')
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
    await assertRequests(site, requests, urls)
    const receipts = requests
      .filter(({ method }) => method === 'POST')
      .map(({ data }) => JSON.parse(data))
      .filter((call) => call.method === 'eth_getTransactionReceipt')
      .map((call) => call.params[0])
    expect(receipts).toEqual(
      expect.arrayContaining([
        '0xe9f03701bae660a561debe4a98d0b56560da17e4d96a638a9e61c67e671e3f76',
        '0x02c913dc2b43b24591624a57bf1031081a6a774570539ce7ec1feaaa63e4e548',
      ]),
    )
  } finally {
    try {
      await browser?.close()
    } finally {
      await site.close()
    }
  }
})
