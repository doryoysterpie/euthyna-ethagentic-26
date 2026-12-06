// The page's own path with the real parser and the real viem: manifest.json is fetched by
// loadEvidence, then tokenDecimals reads the token from the RPC and compares it with the manifest.
import { readFileSync } from 'node:fs'
import { afterEach, expect, test, vi } from 'vitest'
import { loadEvidence, tokenDecimals } from '../app/auditor/evidence'

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BASE_PATH = '/review'
})
// The verifier that `pnpm build` compiles for the page, unmocked.
vi.mock('@euthyna/verifier', () => import('../.build/verifier/dist/src/index.js'))
const read = name => readFileSync('public/evidence/' + name, 'utf8')
const good = JSON.parse(read('manifest.json'))
const word = hex => '0x' + hex.replace(/^0x/, '').toLowerCase().padStart(64, '0')
const badChecksum = good.mockUSDC.replace(/[a-f]/i, c => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
const zero = '0x' + '0'.repeat(40)

// `token` is the address the chain returns; `empty` models an address with no code.
function serve(mockUSDC, token, empty = false) {
  const calls = []
  vi.stubGlobal('fetch', async (url, init) => {
    const href = typeof url === 'string' ? url : url.url
    if (href.startsWith('/review/evidence/')) {
      const name = href.slice('/review/evidence/'.length)
      return new Response(name === 'manifest.json' ? JSON.stringify({ ...good, mockUSDC }) : name === 'rpc.json' ? '["https://rpc.test"]' : read(name))
    }
    const { id, method, params } = JSON.parse(init?.body ?? (await url.text()))
    calls.push(method)
    const result = method === 'eth_chainId' ? '0x' + good.chainId.toString(16)
      : params[0].to.toLowerCase() === good.settlementVault.toLowerCase() ? word(token)
        : empty ? '0x' : word('0x6')
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  return calls
}
const page = async () => tokenDecimals(await loadEvidence())
const outcome = () => page().then(value => (value === null ? 'refused: null' : 'accepted: ' + value), err => 'refused: ' + err.message)
afterEach(() => vi.unstubAllGlobals())

test('control: the committed manifest is accepted and a different valid token is not', async () => {
  const calls = serve(good.mockUSDC, good.mockUSDC)
  expect(await outcome()).toBe('accepted: 6')
  expect(calls).toEqual(['eth_chainId', 'eth_call', 'eth_call'])
  serve(good.mockUSDC, good.settlementVault)
  expect(await outcome()).toBe('refused: null')
})
test.each([good.mockUSDC.toLowerCase(), '0x' + good.mockUSDC.slice(2).toUpperCase()])('the single-case address %s is accepted', async value => {
  serve(value, good.mockUSDC)
  expect(await outcome()).toBe('accepted: 6')
})
test('a bad mixed-case checksum is refused', async () => {
  expect(badChecksum).not.toBe(good.mockUSDC)
  serve(badChecksum, good.mockUSDC)
  expect(await outcome()).toMatch(/^refused/)
})
test('the zero address is refused when the zero address answers decimals', async () => {
  serve(zero, zero)
  expect(await outcome()).toMatch(/^refused/)
})
test('the zero address is refused when it holds no code', async () => {
  serve(zero, zero, true)
  expect(await outcome()).toMatch(/^refused/)
})
test.each(['not an address', good.mockUSDC.slice(0, -1), good.mockUSDC + '0', good.mockUSDC.slice(2), '', null])('the non-address %j is refused', async value => {
  serve(value, good.mockUSDC)
  expect(await outcome()).toMatch(/^refused/)
})
