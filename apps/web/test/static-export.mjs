import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'

export const prefix = '/euthyna-ethagentic-26'
const mime = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
}

export async function serveExport({ evidenceDir, rpcUrls } = {}) {
  const missing = []
  async function asset(pathname) {
    if (!pathname.startsWith(prefix + '/')) return
    const relative = decodeURIComponent(pathname.slice(prefix.length + 1))
    const fixture = evidenceDir && relative.startsWith('evidence/')
    const root = resolve(fixture ? evidenceDir : 'out')
    let file = resolve(root, fixture ? relative.slice('evidence/'.length) : relative)
    if (file !== root && !file.startsWith(root + sep)) return
    if ((await stat(file)).isDirectory()) file += '/index.html'
    if ((await stat(file)).isFile()) return file
  }
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname
      const file = await asset(pathname)
      if (!file) throw Error('Outside static export')
      const bytes =
        rpcUrls && pathname === prefix + '/evidence/rpc.json'
          ? JSON.stringify(rpcUrls())
          : await readFile(file)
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
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    asset,
    missing,
    close: () =>
      new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}

export function logRequests(ctx, log) {
  ctx.on('request', (req) => log.push({ url: req.url(), method: req.method(), data: req.postData() }))
}

export async function assertRequests(site, log, endpoints) {
  const outside = []
  for (const req of log) {
    const url = new URL(req.url)
    if (endpoints.some((rpc) => new URL(rpc).href === url.href) && req.method === 'POST') continue
    if (url.origin === site.origin && req.method === 'GET' && (await site.asset(url.pathname).catch(() => null)))
      continue
    url.username = ''
    url.password = ''
    outside.push(req.method + ' ' + url.href)
  }
  assert.deepEqual([...new Set(outside)], [], 'Requests outside the static files and RPC URLs')
}
