import assert from 'node:assert/strict'
import { before, after, test } from 'node:test'
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { parseBundle, statusLines, verify } from '../.build/verifier/dist/src/index.js'
import { localRpc, startAnvil } from '../scripts/anvil.mjs'

const prefix = '/euthyna-ethagentic-26'
const out = resolve('out')
const evidence = (name) => readFile('public/evidence/' + name, 'utf8')
const mime = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
}
let server, origin, browser, context, node, manifest, settlements, urls
const requests = [],
  missing = []
async function asset(pathname) {
  if (!pathname.startsWith(prefix + '/')) return
  let file = resolve(out, '.' + decodeURIComponent(pathname.slice(prefix.length)))
  if (!file.startsWith(out + sep) && file !== out) return
  if ((await stat(file)).isDirectory()) file += '/index.html'
  if ((await stat(file)).isFile()) return file
}
async function open() {
  const page = await context.newPage()
  await page.goto(origin + prefix + '/auditor/')
  return page
}
async function ready(page, id, sample) {
  const panel = page.locator('[data-panel="' + id + '"][data-evidence="' + sample + '"]')
  await panel.waitFor({ timeout: 45000 })
  return panel
}
const states = (panel) => panel.locator('[data-stage] .status').allTextContents()

before(
  async () => {
    manifest = JSON.parse(await evidence('manifest.json'))
    settlements = JSON.parse(await evidence('settlements.json'))
    urls = JSON.parse(await evidence('rpc.json'))
    node = await startAnvil(manifest)
    for (const file of ['order1.json', 'order4.json']) {
      assert.equal(
        await node.settle(parseBundle(await evidence(file))),
        settlements[file],
        'Replayed settlement transaction hash',
      )
    }
    server = createServer(async (req, res) => {
      try {
        const file = await asset(new URL(req.url, 'http://localhost').pathname)
        if (!file) throw Error('Outside static export')
        const bytes = await readFile(file)
        res.writeHead(200, {
          'content-type': mime[extname(file)] || 'application/octet-stream',
          'cache-control': 'no-store',
        })
        res.end(bytes)
      } catch {
        missing.push(req.url)
        res.writeHead(404)
        res.end()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    origin = 'http://127.0.0.1:' + server.address().port
    const endpoint = process.env.AUDITOR_BROWSER_WS_ENDPOINT
    browser = endpoint
      ? await chromium.connect(endpoint, { exposeNetwork: '<loopback>' })
      : await chromium.launch({ headless: true })
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
    if (urls.includes('https://auditor-rpc.test/')) {
      await context.route('https://auditor-rpc.test/**', async (route) => {
        try {
          const response = await fetch(localRpc, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: route.request().postData(),
          })
          await route.fulfill({
            status: response.status,
            contentType: 'application/json',
            body: await response.text(),
          })
        } catch {
          await route.abort()
        }
      })
    }
    context.on('request', (req) => requests.push({ url: req.url(), method: req.method() }))
  },
  { timeout: 150000 },
)
after(async () => {
  try {
    await browser?.close()
  } finally {
    try {
      if (node) await node.stop()
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve))
    }
  }
})

test('both settled orders pass all three stages in the static export', async () => {
  const page = await open()
  try {
    for (const n of [1, 4]) {
      const panel = await ready(page, 'order' + n, 'order' + n + '.json')
      assert.deepEqual(await states(panel), ['PASS', 'PASS', 'PASS'], 'Order #' + n)
      assert.equal(await panel.locator('.amount').innerText(), '4 mUSDC')
    }
    await page.locator('#manifest .note').filter({ hasText: '(RPC)' }).waitFor()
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
test('the rogue mandate fails the pinned authority check', async () => {
  const page = await open()
  try {
    await page.getByRole('button', { name: 'Verify rogue bundle' }).click()
    const panel = await ready(page, 'rogue', 'rogue-authority-bundle.json')
    assert.equal((await states(panel))[0], 'FAIL')
    assert.match(await panel.locator('[data-stage="1"]').innerText(), /UNTRUSTED_AUTHORITY/)
  } finally {
    await page.close()
  }
})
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
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
    await page.getByRole('button', { name: 'Copy Settlement vault address' }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), manifest.settlementVault)
  } finally {
    await page.close()
  }
})

test('keyboard operates both verification controls', async () => {
  const page = await open()
  try {
    await ready(page, 'order1', 'order1.json')
    async function tabTo(control) {
      for (let i = 0; i < 24; i++) {
        await page.keyboard.press('Tab')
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
      assert.fail('Keyboard did not reach ' + (await control.getAttribute('type')))
    }
    await tabTo(page.getByLabel('Use re-signed verdict'))
    await page.keyboard.press('Space')
    const tamper = await ready(page, 'order1', 'order1-beta-resigned-tamper.json')
    assert.match(await tamper.innerText(), /ANCHOR_HASH_MISMATCH/)
    await tabTo(page.getByRole('button', { name: 'Verify rogue bundle' }))
    await page.keyboard.press('Enter')
    assert.match(
      await (await ready(page, 'rogue', 'rogue-authority-bundle.json')).innerText(),
      /UNTRUSTED_AUTHORITY/,
    )
  } finally {
    await page.close()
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
  let page
  try {
    page = await browser.newPage({ serviceWorkers: 'block' })
    const posts = []
    page.on('request', (req) => {
      if (req.method() === 'POST') posts.push({ url: req.url(), rpc: req.postDataJSON() })
    })
    await page.route('**/evidence/rpc.json', (route) => route.fulfill({ json: [first, localRpc] }))
    await page.goto(origin + prefix + '/auditor/')
    for (const n of [1, 4]) {
      const name = 'order' + n + '.json'
      const panel = await ready(page, 'order' + n, name)
      assert.deepEqual(await states(panel), ['PASS', 'PASS', 'PASS'], 'Live stages for ' + name)
    }
    await page.locator('#manifest .note').filter({ hasText: '(RPC)' }).waitFor()
    assert.ok(stalledPosts > 0, 'First endpoint received a POST')
    assert.equal(posts[0].url, first + '/')
    const receipts = posts
      .filter(({ url, rpc }) => url === localRpc + '/' && rpc.method === 'eth_getTransactionReceipt')
      .map(({ rpc }) => rpc.params[0])
    for (const name of ['order1.json', 'order4.json']) assert.ok(receipts.includes(settlements[name]), name)
  } finally {
    try {
      await page?.close()
    } finally {
      const closed = new Promise((resolve) => stalled.close(resolve))
      stalled.closeAllConnections()
      await closed
    }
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
test('the browser requests only exported files and configured RPC URLs', async () => {
  const outside = []
  for (const req of requests) {
    const url = new URL(req.url)
    if (urls.some((rpc) => new URL(rpc).href === url.href) && req.method === 'POST') continue
    if (url.origin === origin && req.method === 'GET' && (await asset(url.pathname).catch(() => null)))
      continue
    outside.push(req.method + ' ' + url.pathname)
  }
  assert.deepEqual([...new Set(outside)], [], 'Requests outside the static files and RPC URLs')
  assert.deepEqual(missing, [], 'Missing static files')
  assert.ok(
    requests.some((req) => urls.some((rpc) => req.url === new URL(rpc).href) && req.method === 'POST'),
  )
  assert.ok(requests.some((req) => req.url.endsWith('/cache/order4.json')))
})
