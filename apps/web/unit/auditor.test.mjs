import { beforeEach, expect, test, vi } from 'vitest'
import { createPublicClient, http, parseAbi } from 'viem'
import { parseManifest, statusLines, verify } from '@euthyna/verifier'
import { file, inspect, loadEvidence, tokenDecimals } from '../app/auditor/evidence'
import { formatFee } from '../app/auditor/format'

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BASE_PATH = '/review'
})
vi.mock('@euthyna/verifier', () => ({ parseManifest: vi.fn(), verify: vi.fn(), statusLines: vi.fn() }))
vi.mock('viem', async (original) => ({ ...(await original()), createPublicClient: vi.fn(), http: vi.fn() }))
const root = '/review/evidence/'
const one = '0x' + 'aB'.repeat(32),
  four = '0x' + '00'.repeat(32)
const manifest = {
  chainId: 11155111,
  settlementVault: '0x' + 'ab'.repeat(20),
  mockUSDC: '0x' + 'cd'.repeat(20),
}
const urls = ['https://rpc.test']
const settlements = { 'order1.json': one, 'order4.json': four }
const evidence = { manifest, urls, settlements }
let files, fetchFile
beforeEach(() => {
  vi.resetAllMocks()
  files = {
    'manifest.json': 'raw manifest',
    'rpc.json': JSON.stringify(urls),
    'settlements.json': JSON.stringify(settlements),
  }
  fetchFile = vi.fn(async (url) => {
    const contents = files[url.slice(root.length)]
    return contents === undefined ? new Response(null, { status: 404 }) : new Response(contents)
  })
  vi.stubGlobal('fetch', fetchFile)
  parseManifest.mockReturnValue(manifest)
})

test('static files use the export prefix, reject redirects and name missing assets', async () => {
  files['sample.json'] = 'bytes'
  expect(await file('sample.json')).toBe('bytes')
  expect(fetchFile).toHaveBeenCalledWith(root + 'sample.json', { redirect: 'error' })
  await expect(file('absent.json')).rejects.toThrow('Could not load absent.json')
})

test('loading evidence binds the parsed manifest, endpoints and both settlement hashes', async () => {
  expect(await loadEvidence()).toEqual(evidence)
  expect(parseManifest).toHaveBeenCalledExactlyOnceWith('raw manifest')
  for (const count of [1, 2, 3]) {
    const endpoints = ['http://localhost:8545', 'https://backup.test', 'http://third.test'].slice(0, count)
    files['rpc.json'] = JSON.stringify(endpoints)
    expect((await loadEvidence()).urls).toEqual(endpoints)
  }
})

test('RPC lists reject invalid counts, schemes, credentials and non-string entries', async () => {
  for (const invalid of [
    null,
    {},
    [],
    Array(4).fill(urls[0]),
    [2],
    [urls[0], false],
    ['ftp://rpc.test'],
    ['https://user@rpc.test'],
    ['https://:secret@rpc.test'],
  ]) {
    files['rpc.json'] = JSON.stringify(invalid)
    await expect(loadEvidence()).rejects.toThrow('Invalid rpc.json')
  }
  files['rpc.json'] = JSON.stringify(['relative'])
  await expect(loadEvidence()).rejects.toThrow()
})

test('both order hashes require an anchored 32-byte hexadecimal value', async () => {
  for (const name of Object.keys(settlements)) {
    for (const value of [
      undefined,
      null,
      '',
      one.slice(2),
      one.slice(0, -1),
      one + 'a',
      'a' + one,
      one + '!',
      one.replace('a', 'g'),
    ]) {
      files['settlements.json'] = JSON.stringify({ ...settlements, [name]: value })
      await expect(loadEvidence()).rejects.toThrow('Missing settlement hash for ' + name)
    }
  }
})

test('settlement hashes must be JSON strings even when an array contains a valid hash', async () => {
  for (const name of Object.keys(settlements)) {
    files['settlements.json'] = JSON.stringify({ ...settlements, [name]: [settlements[name]] })
    await expect(loadEvidence()).rejects.toThrow('Missing settlement hash for ' + name)
  }
})

test('cancellation while reading the bundle stops before RPC verification', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled during bundle read')
  fetchFile.mockResolvedValueOnce({
    ok: true,
    text: async () => {
      controller.abort(reason)
      return 'bundle'
    },
  })
  verify.mockResolvedValue({ stage3: { status: 'PASS' } })
  await expect(inspect(evidence, 1, 'sample.json', controller.signal)).rejects.toBe(reason)
  expect(verify.mock.calls.length, 'RPC calls after cancellation').toBe(0)
})

test('cancellation during RPC verification stops before returning the report', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled during verification')
  files['sample.json'] = 'bundle'
  verify.mockImplementationOnce(async () => {
    controller.abort(reason)
    return { stage3: { status: 'PASS' } }
  })
  await expect(inspect(evidence, 1, 'sample.json', controller.signal)).rejects.toBe(reason)
  expect(verify).toHaveBeenCalledTimes(1)
})

test('RPC verification receives the caller’s abort signal', async () => {
  const caller = new AbortController()
  const reason = new Error('cancel the live read')
  files['sample.json'] = 'bundle'
  let request
  verify.mockImplementationOnce(async (_manifest, _bundle, input) => {
    request = input.signal
    caller.abort(reason)
    return { stage3: { status: 'PASS' } }
  })
  await expect(inspect(evidence, 1, 'sample.json', caller.signal)).rejects.toBe(reason)
  expect(verify).toHaveBeenCalledTimes(1)
  expect(request?.reason, 'RPC verification must receive the caller’s cancellation').toBe(reason)
})

test('live reports use the selected sample and order transaction without reading a cache', async () => {
  files['sample.json'] = 'signed bytes'
  for (const [n, tx] of [
    [1, one],
    [4, four],
  ])
    for (const status of ['PASS', 'FAIL', 'CACHED']) {
      const live = { stage3: { status } }
      verify.mockResolvedValueOnce(live)
      expect(await inspect(evidence, n, 'sample.json')).toEqual({ report: live })
      expect(verify).toHaveBeenLastCalledWith(manifest, 'signed bytes', { mode: 'rpc', tx, urls, signal: expect.any(AbortSignal) })
    }
  expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(Array(6).fill(root + 'sample.json'))
  expect(statusLines).not.toHaveBeenCalled()
})

test('offline reports keep local verification and display the chosen receipt cache', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const live = { stage3: { status: 'UNCONFIRMED' } },
    cached = { stage3: { status: 'CACHED' } }
  files['sample.json'] = 'bundle'
  files['cache/order4.json'] = 'cached receipt'
  verify.mockImplementation(async (_manifest, _bundle, input) => input.mode === 'cache' ? cached : live)
  statusLines
    .mockReturnValueOnce(['a', 'b', 'c', 'local'])
    .mockReturnValueOnce(['a', 'b', 'chain', 'playback'])
  const pending = inspect(evidence, 4, 'sample.json')
  await vi.runAllTimersAsync()
  expect(await pending).toEqual({
    report: cached,
    localLine: 'local',
    chainLine: 'chain',
    playback: 'playback',
  })
  expect(verify.mock.calls).toEqual([
    ...Array(4).fill([manifest, 'bundle', { mode: 'rpc', tx: four, urls, signal: expect.any(AbortSignal) }]),
    [manifest, 'bundle', { mode: 'cache', tx: four, cache: 'cached receipt' }],
  ])
  expect(statusLines.mock.calls).toEqual([[live], [cached]])
})

test('offline reports preserve the local line when cached evidence cannot be read or verified', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  files['sample.json'] = 'bundle'
  const live = { stage3: { status: 'UNCONFIRMED' } }
  for (const cache of [undefined, 'invalid']) {
    files['cache/order1.json'] = cache
    verify.mockReset().mockImplementation(async (_manifest, _bundle, input) => {
      if (input.mode === 'cache') throw Error('invalid cache')
      return live
    })
    statusLines.mockReturnValue(['a', 'b', 'c', 'local'])
    const pending = inspect(evidence, 1, 'sample.json')
    await vi.runAllTimersAsync()
    expect(await pending).toEqual({ report: live, localLine: 'local' })
    expect(verify.mock.calls.filter(([, , input]) => input.mode === 'rpc')).toHaveLength(4)
  }
})

test('token decimals fail over and bind both getter targets and the chain ID', async () => {
  const endpoints = [
    'https://down.test',
    'https://other.test',
    'https://wrong-token.test',
    'https://correct.test',
  ]
  const token = '0x' + 'CD'.repeat(20)
  const abi = parseAbi([
    'function paymentToken() view returns (address)',
    'function decimals() view returns (uint8)',
  ])
  http.mockImplementation((url) => url)
  const clients = endpoints.map(() => ({
    getChainId: vi.fn().mockResolvedValue(manifest.chainId),
    readContract: vi.fn(),
  }))
  clients[0].getChainId.mockRejectedValue(Error('unavailable'))
  clients[1].getChainId.mockResolvedValue(1)
  clients[2].readContract.mockResolvedValue('0x' + 'ac'.repeat(20))
  clients[3].readContract.mockResolvedValueOnce(token).mockResolvedValueOnce(6)
  createPublicClient.mockImplementation(({ transport }) => clients[endpoints.indexOf(transport)])
  expect(await tokenDecimals({ ...evidence, urls: endpoints })).toBe(6)
  expect(http.mock.calls).toEqual(endpoints.map((url) => [url, { retryCount: 0, timeout: 4500, fetchOptions: { signal: undefined } }]))
  expect(clients[0].readContract).not.toHaveBeenCalled()
  expect(clients[1].readContract).not.toHaveBeenCalled()
  expect(clients[2].readContract.mock.calls).toEqual([
    [{ address: manifest.settlementVault, abi, functionName: 'paymentToken' }],
  ])
  expect(clients[3].readContract.mock.calls).toEqual([
    [{ address: manifest.settlementVault, abi, functionName: 'paymentToken' }],
    [{ address: token, abi, functionName: 'decimals' }],
  ])
  expect(await tokenDecimals({ ...evidence, urls: endpoints.slice(0, 3) })).toBeNull()
})

test('fees keep exact base units and use confirmed decimals including zero', () => {
  expect(formatFee('9007199254740993', null, 6)).toBe('9007199254.740993')
  expect(formatFee('1200', 2, 6)).toBe('12')
  expect(formatFee('1200', 0, 6)).toBe('1200')
  expect(formatFee('0', null, 6)).toBe('0')
})

test('an empty endpoint list verifies offline before replaying the order cache', async () => {
  files['order4.json'] = 'signed four'
  files['cache/order4.json'] = 'cached four'
  const local = { stage3: { status: 'UNCONFIRMED' } }
  const cached = { stage3: { status: 'CACHED' } }
  verify.mockResolvedValueOnce(local).mockResolvedValueOnce(cached)
  statusLines.mockReturnValueOnce(['', '', '', 'local']).mockReturnValueOnce(['', '', 'chain', 'unsigned'])
  expect(await inspect({ ...evidence, urls: [] }, 4, 'order4.json')).toEqual({
    report: cached, localLine: 'local', chainLine: 'chain', playback: 'unsigned',
  })
  expect(verify.mock.calls).toEqual([
    [manifest, 'signed four', { mode: 'offline' }],
    [manifest, 'signed four', { mode: 'cache', tx: four, cache: 'cached four' }],
  ])
})

test('decimals reads receive the active abort signal and skip endpoints after cancellation', async () => {
  const controller = new AbortController()
  const signal = controller.signal
  createPublicClient.mockReturnValue({ getChainId: async () => {
    controller.abort()
    throw signal.reason
  } })
  await expect(tokenDecimals({ ...evidence, urls: [...urls, 'https://backup.test'] }, signal))
    .rejects.toBe(signal.reason)
  expect(http).toHaveBeenCalledExactlyOnceWith(urls[0], {
    retryCount: 0, timeout: 4500, fetchOptions: { signal },
  })
})

test('a rejected decimals read tries the next matching RPC', async () => {
  const first = vi.fn().mockResolvedValueOnce(manifest.mockUSDC).mockRejectedValueOnce(Error('decimals unavailable'))
  const second = vi.fn().mockResolvedValueOnce(manifest.mockUSDC).mockResolvedValueOnce(6)
  for (const readContract of [first, second]) {
    createPublicClient.mockReturnValueOnce({ getChainId: async () => manifest.chainId, readContract })
  }

  await expect(tokenDecimals({ ...evidence, urls: ['https://first.test', 'https://second.test'] })).resolves.toBe(6)
  expect(second).toHaveBeenCalledTimes(2)
})

test('four live reads rotate the first endpoint and increase the wait between reads', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(0)
    files['sample.json'] = 'bundle'
    const endpoints = ['first', 'second', 'third']
    const reads = []
    statusLines.mockReturnValue(['', '', '', ''])
    verify.mockImplementation(async (_manifest, _bundle, input) => {
      reads.push({ time: Date.now(), urls: input.urls })
      return { stage3: { status: reads.length === 4 ? 'PASS' : 'UNCONFIRMED' } }
    })
    const result = inspect({ ...evidence, urls: endpoints }, 1, 'sample.json')
    await vi.runAllTimersAsync()
    expect((await result).report.stage3.status, 'fourth live read must confirm the receipt').toBe('PASS')
    expect(reads.map(read => read.time), 'live retry schedule').toEqual([0, 1000, 3000, 7000])
    expect(reads.map(read => read.urls), 'endpoint order at each live read').toEqual([
      endpoints, ['second', 'third', 'first'], ['third', 'first', 'second'], endpoints,
    ])
  } finally {
    vi.useRealTimers()
  }
})

test('a stalled live read stops at eight seconds and serves a labelled cache', async () => {
  vi.useFakeTimers()
  try {
    files['sample.json'] = 'bundle'
    files['cache/order1.json'] = 'recorded receipt'
    const unavailable = { stage3: { status: 'UNCONFIRMED' } }
    const cached = { stage3: { status: 'CACHED' } }
    const started = Date.now()
    const reads = []
    let liveSignal
    verify.mockImplementation(async (_manifest, _bundle, input) => {
      if (input.mode === 'cache') return cached
      if (input.mode === 'offline') return unavailable
      liveSignal = input.signal
      const read = { start: Date.now() - started }
      reads.push(read)
      input.signal?.addEventListener('abort', () => { read.end = Date.now() - started }, { once: true })
      await new Promise(resolve => setTimeout(resolve, 15000))
      return unavailable
    })
    statusLines.mockReturnValue(['', '', 'CACHED', 'unsigned'])
    const pending = inspect(evidence, 1, 'sample.json')
    await vi.advanceTimersByTimeAsync(7999)
    expect(verify.mock.calls.some(([, , input]) => input.mode === 'cache')).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(liveSignal?.aborted, 'the stalled read must stop at eight seconds').toBe(true)
    expect(reads, 'all four stalled reads must have bounded lifetimes').toEqual([
      { start: 0, end: 4000 }, { start: 4000, end: 6000 },
      { start: 6000, end: 7000 }, { start: 7000, end: 8000 },
    ])
    expect((await pending).report.stage3.status).toBe('CACHED')
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})

test('a live reply after the deadline cannot replace the cached result', async () => {
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    files['sample.json'] = 'bundle'
    files['cache/order1.json'] = 'saved receipt'
    statusLines.mockReturnValue(['', '', '', ''])
    let reads = 0
    verify.mockImplementation(async (_manifest, _bundle, input) => {
      if (input.mode === 'rpc') {
        if (++reads === 1) {
          now = 1100
          return { stage3: { status: 'UNCONFIRMED' } }
        }
        await new Promise(resolve => setTimeout(resolve, 0))
        now = 8001
        return { stage3: { status: 'PASS' } }
      }
      return { stage3: { status: input.mode === 'cache' ? 'CACHED' : 'UNCONFIRMED' } }
    })
    const result = await inspect(evidence, 1, 'sample.json')
    expect(result.report.stage3.status, 'late RPC reply must yield to cache').toBe('CACHED')
  } finally {
    clock.mockRestore()
  }
})

test('a healthy first verification can finish after the first backoff interval', async () => {
  vi.useFakeTimers()
  try {
    files['sample.json'] = 'bundle'
    verify.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 2500))
      return { stage3: { status: 'PASS' } }
    })
    const pending = inspect(evidence, 1, 'sample.json')
    await vi.advanceTimersByTimeAsync(2500)
    expect(verify.mock.calls.length, 'one healthy read must finish without restarting').toBe(1)
    expect((await pending).report.stage3.status).toBe('PASS')
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})

test('the two orders start on different configured endpoints', async () => {
  files['sample.json'] = 'bundle'
  const source = { ...evidence, urls: ['first', 'second', 'third'] }
  verify.mockResolvedValue({ stage3: { status: 'PASS' } })
  await Promise.all([inspect(source, 1, 'sample.json'), inspect(source, 4, 'sample.json')])
  const reads = Object.fromEntries(verify.mock.calls.map(([, , input]) => [input.tx, input.urls]))
  expect(reads[four][0], 'concurrent orders must start on different endpoints').not.toBe(reads[one][0])
  expect(reads).toEqual({ [one]: source.urls, [four]: ['second', 'third', 'first'] })
})

test.each(['bundle', 'cache'])('a stalled static %s ends the inspection within eight seconds', async asset => {
  vi.useFakeTimers()
  try {
    const stalled = asset === 'bundle' ? 'sample.json' : 'cache/order1.json'
    let reached = false
    let requestSignal
    fetchFile.mockImplementation(async (url, init) => {
      if (url !== root + stalled) return new Response('bundle')
      reached = true
      requestSignal = init?.signal
      return new Promise(() => {})
    })
    const unavailable = { stage3: { status: 'UNCONFIRMED' } }
    verify.mockResolvedValue(unavailable)
    statusLines.mockReturnValue(['', '', '', ''])
    let outcome
    const source = { ...evidence, urls: [] }
    const inspection = inspect(source, 1, 'sample.json').then(
      value => { outcome = value.report.stage3.status },
      () => { outcome = 'refused' },
    )
    await vi.advanceTimersByTimeAsync(7999)
    expect(reached, 'the stalled static request must be reached').toBe(true)
    expect(outcome).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(outcome, 'the stalled static ' + asset + ' must finish by eight seconds')
      .toBe(asset === 'bundle' ? 'refused' : 'UNCONFIRMED')
    expect(requestSignal?.aborted).toBe(true)
    await inspection
  } finally {
    vi.useRealTimers()
  }
})
