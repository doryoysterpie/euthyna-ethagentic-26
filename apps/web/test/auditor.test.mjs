import assert from 'node:assert/strict'
import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseBundle, statusLines, verify } from '../.build/verifier/dist/src/index.js'
import { startAnvil } from '../scripts/anvil.mjs'
import { expectLoadBudget } from './load-budget.mjs'
import { assertRequests, logRequests, prefix, serveExport } from './static-export.mjs'

test.describe.configure({ mode: 'serial' })

const evidenceDir = process.env.AUDITOR_TEST_EVIDENCE_DIR ?? 'test/fixtures/anvil'
const evidence = (name) => readFile(evidenceDir + '/' + name, 'utf8')
let site, origin, browser, context, node, manifest, settlements, urls, localRpc
const requests = []
async function open(ctx = context) {
  const page = await ctx.newPage()
  await page.goto(origin + prefix + '/auditor/')
  return page
}
async function ready(page, id, sample) {
  const panel = page.locator('[data-panel="' + id + '"][data-evidence="' + sample + '"]')
  await panel.waitFor({ timeout: 45000 })
  return panel
}
const states = (panel) => panel.locator('[data-stage] .status').allTextContents()

test.beforeAll(async ({ playwright, browserName }) => {
  test.setTimeout(150000)
  const engine = playwright[browserName]
  manifest = JSON.parse(await evidence('manifest.json'))
  settlements = JSON.parse(await evidence('settlements.json'))
  node = await startAnvil(manifest)
  localRpc = node.url
  urls = [localRpc]
  for (const file of ['order1.json', 'order4.json']) {
    assert.equal(
      await node.settle(parseBundle(await evidence(file))),
      settlements[file],
      'Replayed settlement transaction hash',
    )
  }
  site = await serveExport({ evidenceDir, rpcUrls: () => urls })
  origin = site.origin
  const endpoint = process.env.AUDITOR_BROWSER_WS_ENDPOINT
  browser = endpoint
    ? await engine.connect(endpoint, { exposeNetwork: '<loopback>' })
    : await engine.launch({ headless: true })
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  logRequests(context, requests)
})
test.afterAll(async () => {
  try {
    await browser?.close()
  } finally {
    try {
      if (node) await node.stop()
    } finally {
      await site?.close()
    }
  }
})

test('independent Anvils use distinct ports and rpc.json serves this run', async () => {
  const second = await startAnvil(manifest)
  try {
    assert.notEqual(second.url, node.url)
    if (process.env.AUDITOR_TEST_EVIDENCE_DIR) {
      const response = await fetch(origin + prefix + '/evidence/manifest.json')
      const servedManifest = await response.json()
      assert.equal(servedManifest.chainId, 11155111, 'served imported manifest chainId')
      assert.deepEqual(servedManifest, manifest, 'served manifest matches the imported set')
    }
    const served = await fetch(origin + prefix + '/evidence/rpc.json')
    assert.deepEqual(await served.json(), [node.url], 'served RPC belongs to this run')
  } finally {
    await second.stop()
  }
})

test('three rate-limited receipts stay Checking until the fourth read passes', async () => {
  const retryContext = await browser.newContext({ serviceWorkers: 'block' })
  logRequests(retryContext, requests)
  const page = await retryContext.newPage()
  const receipts = Array.from({ length: 4 }, () => Promise.withResolvers())
  const start = new Date('2026-01-01T00:00:00Z')
  await page.clock.install({ time: start })
  await page.clock.pauseAt(new Date(start.getTime() + 1000))
  const resume = Promise.withResolvers()
  let attempts = 0
  try {
    await page.route(url => url.href === new URL(localRpc).href, async route => {
      const call = route.request().postDataJSON()
      if (call.method === 'eth_getTransactionReceipt' && call.params[0] === settlements['order1.json']) {
        attempts++
        if (attempts <= 3) {
          await route.fulfill({ status: 429, body: 'Too many requests' })
          receipts[attempts - 1].resolve()
          return
        }
        receipts[3].resolve()
        await resume.promise
      }
      return route.continue()
    })
    await page.goto(origin + prefix + '/auditor/')
    for (const [index, delay] of [1000, 2000, 4000].entries()) {
      await receipts[index].promise
      await page.clock.fastForward(delay)
    }
    await receipts[3].promise
    expect(attempts, 'the fourth receipt read must follow three rate limits').toBe(4)
    await expect(page.locator('[data-panel="order1"] [data-stage="3"] .status')).toHaveText('Checking')
    resume.resolve()
    await expect.poll(async () => states(await ready(page, 'order1', 'order1.json'))).toEqual(['PASS', 'PASS', 'PASS'])
  } finally {
    resume.resolve()
    await retryContext.close()
  }
})

test('both settled orders pass all three stages in the static export', async () => {
  const page = await open()
  try {
    await page.locator('#manifest .note').filter({ hasText: '(RPC)' }).waitFor()
    for (const n of [1, 4]) {
      const panel = await ready(page, 'order' + n, 'order' + n + '.json')
      assert.deepEqual(await states(panel), ['PASS', 'PASS', 'PASS'], 'Order #' + n)
      assert.equal(await panel.locator('.amount').innerText(), '4 mUSDC (RPC)')
      for (const value of await panel.locator('.fees dd').allTextContents())
        assert.match(value, /mUSDC \(RPC\)/)
    }
    assert.equal(
      await page.locator('main section .local').count(),
      manifest.chainId === 31337 ? await page.locator('main section').count() : 0,
    )
  } finally {
    await page.close()
  }
})
test('the re-signed verdict fails the chain anchor only', async () => {
  const page = await open()
  try {
    await ready(page, 'order1', 'order1.json')
    await page.getByLabel('Use re-signed verdict').check()
    const panel = await ready(page, 'order1', 'order1-beta-resigned-tamper.json')
    assert.deepEqual(await states(panel), ['PASS', 'PASS', 'FAIL'])
    assert.match(await panel.locator('[data-stage="3"]').innerText(), /ANCHOR_HASH_MISMATCH/)
    await page.getByLabel('Use re-signed verdict').uncheck()
    assert.deepEqual(await states(await ready(page, 'order1', 'order1.json')), ['PASS', 'PASS', 'PASS'])
  } finally {
    await page.close()
  }
})
test('the rogue mandate fails the pinned authority check when orders finish during a click', async () => {
  const page = await context.newPage()
  const gate = Promise.withResolvers()
  const pausedOrders = new Set()
  try {
    await page.route(/\/evidence\/order[14]\.json$/, async route => {
      pausedOrders.add(new URL(route.request().url()).pathname.split('/').pop())
      await gate.promise
      await route.continue()
    })
    await page.goto(origin + prefix + '/auditor/')
    const button = page.getByRole('button', { name: 'Verify rogue bundle' })
    await expect(button).toBeEnabled()
    await expect.poll(() => [...pausedOrders].sort()).toEqual(['order1.json', 'order4.json'])
    const fees = []
    for (const order of ['order1', 'order4']) {
      const row = page.locator(`[data-panel="${order}"] .fees`)
      await expect(row).toHaveAttribute('data-pending', 'true')
      fees.push({ order, row, pendingHeight: await row.evaluate(el => el.getBoundingClientRect().height) })
    }
    await button.hover()
    const before = await button.boundingBox()
    assert.ok(before)
    await page.mouse.down()
    gate.resolve()
    await ready(page, 'order1', 'order1.json')
    await ready(page, 'order4', 'order4.json')
    const after = await button.boundingBox()
    assert.ok(after)
    expect(Math.abs(after.x - before.x), 'horizontal button movement').toBeLessThanOrEqual(1)
    expect(Math.abs(after.y - before.y), 'vertical button movement').toBeLessThanOrEqual(1)
    for (const { order, row, pendingHeight } of fees) {
      expect(await row.evaluate(el => el.getBoundingClientRect().height), order + ' fee summary height').toBe(pendingHeight)
    }
    await page.mouse.up()
    await expect(page.locator('[data-panel="rogue"] .stages')).toBeVisible()
    const panel = await ready(page, 'rogue', 'rogue-authority-bundle.json')
    assert.equal((await states(panel))[0], 'FAIL')
    assert.match(await panel.locator('[data-stage="1"]').innerText(), /UNTRUSTED_AUTHORITY/)
  } finally {
    gate.resolve()
    await page.close()
  }
})
test('a verification error releases the space for the fee summary', async () => {
  const page = await context.newPage()
  try {
    await page.route('**/evidence/order1.json', route => route.fulfill({ status: 503, body: '' }))
    await page.goto(origin + prefix + '/auditor/')
    const order = page.locator('[data-panel="order1"]')
    await expect(order.getByRole('alert')).toHaveText('Could not load order1.json')
    await expect(order.locator('.fees')).toHaveCount(0)
  } finally {
    await page.close()
  }
})

test('a refused bundle shows the field and the reason as an error, with no stage or fee left unfinished', async () => {
  const page = await context.newPage()
  try {
    for (const name of ['order1.json', 'rogue-authority-bundle.json']) {
      // The first requiredFieldCount is alpha's. The edit is on the text, so no number is rewritten.
      const bundle = await evidence(name)
      const refused = bundle.replace(/"requiredFieldCount":\s*\d+,\s*/, '')
      assert.notEqual(refused, bundle, name + ' is unchanged')
      await page.route('**/evidence/' + name, route => route.fulfill({ contentType: 'application/json', body: refused }))
    }
    await page.goto(origin + prefix + '/auditor/')
    await page.getByRole('button', { name: 'Verify rogue bundle' }).click()
    for (const id of ['order1', 'rogue']) {
      const panel = page.locator('[data-panel="' + id + '"]')
      await expect(panel.getByRole('alert')).toHaveText('alpha.message.requiredFieldCount: missing key')
      await expect(panel.locator('[data-stage], .status, .amount, .fees'), id + ' results').toHaveCount(0)
      await expect(panel, id + ' pending marks').not.toContainText(/Checking|…/)
    }
  } finally {
    await page.close()
  }
})

async function scan(page, scheme) {
  await page.addScriptTag({ path: fileURLToPath(import.meta.resolve('axe-core/axe.min.js')) })
  const issues = await page.evaluate(async () =>
    (
      await axe.run(document, {
        runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      })
    ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
  )
  assert.deepEqual(issues, [], scheme + ' accessibility violations')
  assert.equal(await page.locator('html').evaluate((el) => getComputedStyle(el).colorScheme), scheme)
}
for (const scheme of ['light', 'dark']) {
  test('accessible auditor in ' + scheme + ' scheme', async () => {
    const page = await open()
    try {
      await page.emulateMedia({ colorScheme: scheme })
      await ready(page, 'order4', 'order4.json')
      await page.getByLabel('Use re-signed verdict').check()
      await ready(page, 'order1', 'order1-beta-resigned-tamper.json')
      await page.getByRole('button', { name: 'Verify rogue bundle' }).click()
      await ready(page, 'rogue', 'rogue-authority-bundle.json')
      await page.locator('summary').first().click()
      await scan(page, scheme)
    } finally {
      await page.close()
    }
  })
}

test('375px viewport fits the manifest and copies a full address', async () => {
  const page = await open()
  try {
    await page.setViewportSize({ width: 375, height: 812 })
    await ready(page, 'order1', 'order1.json')
    const [scroll, viewport] = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ])
    assert.equal(scroll, viewport, '375px document width')
    for (const [height, oneLine] of await page.locator('.addresses .copy').evaluateAll((buttons) =>
      buttons.map((button) => {
        const reference = button.cloneNode(true)
        Object.assign(reference.style, { position: 'absolute', width: 'max-content', whiteSpace: 'nowrap' })
        button.parentElement.append(reference)
        const heights = [button.getBoundingClientRect().height, reference.getBoundingClientRect().height]
        reference.remove()
        return heights
      }),
    ))
      assert.equal(height, oneLine, 'Copy button height equals one line')
    const chromium = browser.browserType().name() === 'chromium'
    await page.getByRole('button', { name: 'Copy Settlement vault address' }).click()
    if (chromium) {
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(manifest.settlementVault)
      return
    }
    const pasteTarget = await page.evaluateHandle(() => {
      const input = document.createElement('textarea')
      document.body.append(input)
      input.focus()
      return input
    })
    const modifier = await page.evaluate(() => (/Mac/.test(navigator.platform) ? 'Meta' : 'Control'))
    await page.keyboard.press(modifier + '+v')
    await expect.poll(() => pasteTarget.evaluate((input) => input.value)).toBe(manifest.settlementVault)
  } finally {
    await page.close()
  }
})

async function tabKey(page) {
  const macWebKit = browser.browserType().name() === 'webkit' &&
    await page.evaluate(() => /Mac/.test(navigator.platform))
  return macWebKit ? 'Alt+Tab' : 'Tab'
}

test('keyboard reaches and operates every auditor control', async () => {
  const keyboard = await browser.newContext({ serviceWorkers: 'block' })
  try {
    logRequests(keyboard, requests)
    if (browser.browserType().name() === 'chromium')
      await keyboard.grantPermissions(['clipboard-write'], { origin })
    const page = await open(keyboard)
    await ready(page, 'order1', 'order1.json')
    const nextControl = await tabKey(page)
    async function tabTo(control) {
      for (let i = 0; i < 24; i++) {
        await page.keyboard.press(nextControl)
        if (await control.evaluate((el) => el === document.activeElement)) {
          assert.equal(
            await control.evaluate(
              (el) => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none',
            ),
            true,
            'Visible keyboard focus',
          )
          return
        }
      }
      assert.fail('Keyboard did not reach ' + await control.evaluate(el => el.outerHTML))
    }
    const auditorUrl = page.url()
    for (const link of await page.locator('header a').all()) {
      await tabTo(link)
      const destination = new URL(await link.getAttribute('href'), auditorUrl).href
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(destination)
      await page.goto('about:blank')
      await page.goto(auditorUrl)
    }
    async function openFees(id) {
      const panel = await ready(page, id, id + '.json')
      const summary = panel.locator('summary')
      await tabTo(summary)
      await page.keyboard.press('Enter')
      await expect(panel.locator('details')).toHaveAttribute('open', '')
    }
    await openFees('order1')
    await tabTo(page.getByLabel('Use re-signed verdict'))
    await page.keyboard.press('Space')
    const tamper = await ready(page, 'order1', 'order1-beta-resigned-tamper.json')
    assert.match(await tamper.innerText(), /ANCHOR_HASH_MISMATCH/)
    await openFees('order4')
    await tabTo(page.getByRole('button', { name: 'Verify rogue bundle' }))
    await page.keyboard.press('Enter')
    assert.match(
      await (await ready(page, 'rogue', 'rogue-authority-bundle.json')).innerText(),
      /UNTRUSTED_AUTHORITY/,
    )
    for (const copy of await page.locator('.addresses .copy').all()) {
      await tabTo(copy)
      await page.keyboard.press('Enter')
      await expect(copy.locator('..').getByRole('status')).toHaveText('Copied')
    }
  } finally {
    await keyboard.close()
  }
})

test('Sepolia manifest hides the local label and verifies both domains', async () => {
  const page = await context.newPage()
  try {
    await page.route('**/evidence/manifest.json', (route) =>
      route.fulfill({ json: { ...manifest, chainId: 11155111 } }),
    )
    await page.goto(origin + prefix + '/auditor/')
    for (const n of [1, 4]) {
      const panel = await ready(page, 'order' + n, 'order' + n + '.json')
      assert.equal(await page.getByText('LOCAL ANVIL EVIDENCE', { exact: true }).count(), 0)
      if (manifest.chainId === 11155111) {
        assert.deepEqual(await states(panel), ['PASS', 'PASS', 'PASS'])
      } else {
        assert.deepEqual(await states(panel), ['FAIL', 'PASS', 'FAIL'])
        assert.match(await panel.innerText(), /WRONG_DOMAIN/)
        assert.match(await panel.innerText(), /WRONG_CHAIN/)
      }
    }
  } finally {
    await page.close()
  }
})

test('explorer targets follow the Sepolia evidence and make no external requests', async () => {
  const base = 'https://sepolia.etherscan.io'
  for (const chain of ['local', 'sepolia']) {
    const page = await context.newPage()
    const log = []
    page.on('request', req => log.push({ url: req.url(), method: req.method() }))
    try {
      const dir = chain === 'local' ? 'test/fixtures/anvil' : 'public/evidence'
      if (dir !== evidenceDir) {
        await page.route('**/evidence/**', async route => {
          const name = new URL(route.request().url()).pathname.split('/evidence/')[1]
          if (name === 'rpc.json') return route.continue()
          return route.fulfill({ contentType: 'application/json', body: await readFile(dir + '/' + name) })
        })
      }
      await page.goto(origin + prefix + '/auditor/')
      for (const n of [1, 4]) await ready(page, 'order' + n, 'order' + n + '.json')
      const m = JSON.parse(await readFile(dir + '/manifest.json'))
      const tx = JSON.parse(await readFile(dir + '/settlements.json'))
      for (const [label, address] of [['Settlement vault', m.settlementVault], ['Payment token', m.mockUSDC],
        ['Bank authority', m.bankAuthority], ['Release authority', m.releaseAuthority],
        ['Buyer agent', m.buyerAgent], ['Alpha signer', m.providers.alpha.signer],
        ['Alpha payout', m.providers.alpha.payoutRecipient], ['Beta signer', m.providers.beta.signer],
        ['Beta payout', m.providers.beta.payoutRecipient]]) {
        const link = page.locator('.addresses > div').filter({ has: page.getByText(label, { exact: true }) }).getByRole('link')
        if (chain === 'sepolia') await expect(link).toHaveAttribute('href', base + '/address/' + address)
        else await expect(link).toHaveCount(0)
      }
      for (const n of [1, 4]) {
        const link = page.locator('[data-panel="order' + n + '"]').getByRole('link')
        if (chain === 'sepolia') await expect(link).toHaveAttribute('href', base + '/tx/' + tx['order' + n + '.json'])
        else await expect(link).toHaveCount(0)
      }
      if (chain === 'local') await expect(page.locator('a[href^="https://"]')).toHaveCount(0)
      await assertRequests(site, log, [localRpc])
    } finally {
      await page.close()
    }
  }
})

test('both orders reach the second RPC when the first accepts a request and never answers', async () => {
  let stalledPosts = 0
  const stalled = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      })
      res.end()
    } else if (req.method === 'POST') {
      stalledPosts++
      req.resume()
    }
  })
  await new Promise((resolve, reject) => stalled.once('error', reject).listen(0, '127.0.0.1', resolve))
  const first = 'http://127.0.0.1:' + stalled.address().port
  let scenario
  try {
    scenario = await browser.newContext({ serviceWorkers: 'block' })
    const log = []
    logRequests(scenario, log)
    const page = await scenario.newPage()
    await page.route('**/evidence/rpc.json', (route) => route.fulfill({ json: [first, localRpc] }))
    await page.goto(origin + prefix + '/auditor/')
    for (const n of [1, 4]) {
      const name = 'order' + n + '.json'
      const panel = await ready(page, 'order' + n, name)
      assert.deepEqual(await states(panel), ['PASS', 'PASS', 'PASS'], 'Live stages for ' + name)
    }
    await page.locator('#manifest .note').filter({ hasText: '(RPC)' }).waitFor()
    assert.ok(stalledPosts > 0, 'First endpoint received a POST')
    await assertRequests(site, log, [first, localRpc])
    const posts = log
      .filter((req) => req.method === 'POST')
      .map((req) => ({ url: req.url, rpc: JSON.parse(req.data) }))
    assert.equal(posts[0].url, first + '/')
    const receipts = posts
      .filter(({ url, rpc }) => url === localRpc + '/' && rpc.method === 'eth_getTransactionReceipt')
      .map(({ rpc }) => rpc.params[0])
    for (const name of ['order1.json', 'order4.json']) assert.ok(receipts.includes(settlements[name]), name)
  } finally {
    try {
      await scenario?.close()
    } finally {
      const closed = new Promise((resolve) => stalled.close(resolve))
      stalled.closeAllConnections()
      await closed
    }
  }
})

test('live fees identify manifest decimals when the latest decimals read fails', async () => {
  const page = await context.newPage()
  try {
    let denied = 0
    await page.route(localRpc + '/', (route) => {
      const { id, method, params } = route.request().postDataJSON()
      if (method === 'eth_call' && params[0].data === '0x313ce567' && params[1] === 'latest') {
        denied++
        return route.fulfill({
          json: { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } },
        })
      }
      return route.continue()
    })
    await page.goto(origin + prefix + '/auditor/')
    for (const n of [1, 4]) {
      const panel = await ready(page, 'order' + n, 'order' + n + '.json')
      assert.deepEqual(await states(panel), ['PASS', 'PASS', 'PASS'])
      assert.match(await panel.locator('.amount').innerText(), /mUSDC \(manifest\)/)
      for (const value of await panel.locator('.fees dd').allTextContents())
        assert.match(value, /mUSDC \(manifest\)/)
    }
    assert.ok(denied > 0)
  } finally {
    await page.close()
  }
})

test('switching during a pending chain read prevents further live requests', async () => {
  const page = await context.newPage()
  let release
  const gate = new Promise(resolve => { release = resolve })
  let chains = 0
  const continued = []
  try {
    await page.route(localRpc + '/', async route => {
      const request = route.request().postDataJSON()
      if (request.method === 'eth_chainId') {
        chains++
        await gate
        await route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: '0x' + manifest.chainId.toString(16) } }).catch(() => {})
      } else {
        continued.push(request.method)
        await route.continue()
      }
    })
    await page.goto(origin + prefix + '/auditor/')
    await expect.poll(() => chains).toBeGreaterThanOrEqual(3)
    await page.getByLabel('Simulate RPC outage').check()
    release()
    for (const n of [1, 4])
      await expect(page.locator('[data-panel="order' + n + '"] .status')).toHaveText(['PASS', 'PASS', 'CACHED'])
    await page.waitForLoadState('networkidle')
    assert.deepEqual(continued, [], 'RPC methods sent after activating the switch')
  } finally {
    release()
    await page.close()
  }
})

test('keyboard outage switch replays both caches without RPC and restores live verification', async () => {
  const page = await open()
  try {
    await page.locator('#manifest .note').filter({ hasText: '(RPC)' }).waitFor()
    for (const n of [1, 4]) await ready(page, 'order' + n, 'order' + n + '.json')
    const control = page.getByRole('checkbox', { name: 'Simulate RPC outage' })
    await expect(control).toHaveCount(1)
    const nextControl = await tabKey(page)
    for (let i = 0; i < 12 && !(await control.evaluate(el => el === document.activeElement)); i++)
      await page.keyboard.press(nextControl)
    await expect(control).toBeFocused()
    assert.ok(await control.evaluate(el => el.matches(':focus-visible') &&
      getComputedStyle(el).outlineStyle !== 'none' && parseFloat(getComputedStyle(el).outlineWidth) > 0))
    const log = []
    page.on('request', req => log.push(req))
    await page.keyboard.press('Space')
    for (const n of [1, 4]) {
      const name = 'order' + n + '.json'
      const panel = page.locator('[data-panel="order' + n + '"]')
      await expect(panel.locator('.status')).toHaveText(['PASS', 'PASS', 'CACHED'])
      const bundle = await evidence(name)
      const local = await verify(manifest, bundle, { mode: 'offline' })
      const cached = await verify(manifest, bundle, { mode: 'cache', tx: settlements[name], cache: await evidence('cache/' + name) })
      await expect(panel.locator('.localResult')).toHaveText(statusLines(local)[3])
      await expect(panel.locator('.cachedResult')).toHaveText(statusLines(cached)[2])
      await expect(panel.locator('.note').last()).toHaveText(statusLines(cached)[3])
    }
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme })
      await scan(page, scheme)
    }
    assert.deepEqual(log.filter(req => req.method() === 'POST' || req.url() === localRpc + '/').map(req => req.url()), [])
    await control.press('Space')
    for (const n of [1, 4]) await expect(page.locator('[data-panel="order' + n + '"] .status')).toHaveText(['PASS', 'PASS', 'PASS'])
    assert.ok(log.some(req => req.method() === 'POST' && req.url() === localRpc + '/'))
  } finally {
    await page.close()
  }
})

test('both orders show local verification and unsigned cached confirmation during outage', async () => {
  await node.stop()
  node = null
  const page = await open()
  try {
    for (const n of [1, 4]) {
      const name = 'order' + n + '.json',
        bundle = await evidence(name)
      const panel = await ready(page, 'order' + n, name)
      assert.deepEqual(await states(panel), ['PASS', 'PASS', 'CACHED'], 'Cached order #' + n)
      const local = await verify(manifest, bundle, { mode: 'offline' })
      const cached = await verify(manifest, bundle, {
        mode: 'cache',
        tx: settlements[name],
        cache: await evidence('cache/' + name),
      })
      assert.equal(await panel.locator('.localResult').innerText(), statusLines(local)[3])
      assert.equal(await panel.locator('.cachedResult').innerText(), statusLines(cached)[2])
      assert.equal(await panel.locator('.note').last().innerText(), statusLines(cached)[3])
    }
  } finally {
    await page.close()
  }
})
for (const scheme of ['light', 'dark']) {
  test('accessible pending and offline auditor in ' + scheme + ' scheme', async () => {
    if (node) {
      await node.stop()
      node = null
    }
    const page = await context.newPage()
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    try {
      await page.emulateMedia({ colorScheme: scheme })
      await page.route('**/cache/order1.json', (route) => route.abort())
      await page.route('**/rogue-authority-bundle.json', async (route) => {
        await gate
        await route.continue()
      })
      await page.goto(origin + prefix + '/auditor/')
      await ready(page, 'order4', 'order4.json')
      await page.getByLabel('Use re-signed verdict').check()
      const tamper = await ready(page, 'order1', 'order1-beta-resigned-tamper.json')
      assert.equal((await states(tamper))[2], 'UNCONFIRMED')
      assert.equal((await states(await ready(page, 'order4', 'order4.json')))[2], 'CACHED')
      await page.getByRole('button', { name: 'Verify rogue bundle' }).click()
      await page.locator('[data-panel="rogue"] .pending').first().waitFor()
      await page.locator('summary').first().click()
      await scan(page, scheme)
      release()
      const rogue = await ready(page, 'rogue', 'rogue-authority-bundle.json')
      assert.equal((await states(rogue))[0], 'FAIL')
      await scan(page, scheme)
    } finally {
      release()
      await page.close()
    }
  })
}

test('the browser requests only exported files and configured RPC URLs', async () => {
  await assertRequests(site, requests, urls)
  assert.deepEqual(site.missing, [], 'Missing static files')
  assert.ok(
    requests.some((req) => urls.some((rpc) => req.url === new URL(rpc).href) && req.method === 'POST'),
  )
  assert.ok(requests.some((req) => req.url.endsWith('/cache/order4.json')))
})

test('cold auditor load stays within the transfer and script budgets', async () => {
  const exported = await serveExport()
  const fresh = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const page = await fresh.newPage()
    const endpoints = JSON.parse(await readFile('out/evidence/rpc.json', 'utf8'))
    for (const url of endpoints) await page.route(new URL(url).href, route => route.abort())
    await page.goto(exported.origin + prefix + '/auditor/')
    for (const order of [1, 4]) {
      const panel = await ready(page, 'order' + order, 'order' + order + '.json')
      await expect(panel.locator('[data-stage] .status')).toHaveText(['PASS', 'PASS', 'CACHED'])
    }
    const baseline = {
      chromium: { total: 867028, largestScript: 318797 },
      firefox: { total: 867520, largestScript: 318797 },
      webkit: { total: 867230, largestScript: 318811 },
    }[browser.browserType().name()]
    await expectLoadBudget(page, baseline)
  } finally {
    await fresh.close()
    await exported.close()
  }
})
