import { createPublicClient, http, type Abi, type Hex } from 'viem'
import { parseManifest, statusLines, verify, type Report } from '@euthyna/verifier'

const directory = process.env.NEXT_PUBLIC_BASE_PATH + '/evidence/'
export async function file(name: string, signal?: AbortSignal) {
  const response = await fetch(directory + name, { redirect: 'error', signal })
  if (!response.ok) throw Error('Could not load ' + name)
  return response.text()
}
export async function loadEvidence() {
  const [rawManifest, rawRpc, rawSettlements] = await Promise.all(
    ['manifest.json', 'rpc.json', 'settlements.json'].map(name => file(name)),
  )
  const manifest = parseManifest(rawManifest)
  const urls: unknown = JSON.parse(rawRpc)
  if (
    !Array.isArray(urls) ||
    urls.length < 1 ||
    urls.length > 3 ||
    !urls.every((item) => {
      if (typeof item !== 'string') return false
      const url = new URL(item)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    })
  )
    throw Error('Invalid rpc.json')
  const settlements = JSON.parse(rawSettlements) as Record<string, Hex>
  for (const name of ['order1.json', 'order4.json']) {
    const tx = settlements[name]
    if (typeof tx !== 'string' || !/^0x[0-9a-f]{64}$/i.test(tx)) throw Error('Missing settlement hash for ' + name)
  }
  return { manifest, urls: urls as string[], settlements }
}
export type Evidence = Awaited<ReturnType<typeof loadEvidence>>
export type Verification = { report: Report; localLine?: string; chainLine?: string; playback?: string }
async function readBefore(name: string, deadline: number, caller?: AbortSignal): Promise<string> {
  caller?.throwIfAborted()
  const remaining = deadline - performance.now()
  const expired = new Error('Evidence request timed out')
  if (remaining <= 0) throw expired
  const timer = new AbortController()
  const signal = caller ? AbortSignal.any([caller, timer.signal]) : timer.signal
  const timeout = setTimeout(() => timer.abort(expired), remaining)
  const stopped = Promise.withResolvers<never>()
  const onAbort = () => stopped.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const text = await Promise.race([file(name, signal), stopped.promise])
    signal.throwIfAborted()
    if (performance.now() >= deadline) throw expired
    return text
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', onAbort)
  }
}

async function liveReport(evidence: Evidence, order: 1 | 4, bundle: string, tx: Hex, started: number, prepareCache: () => void, signal?: AbortSignal): Promise<Report> {
  const rounds = [
    { retryAt: 1000, stopAt: 4000 }, { retryAt: 3000, stopAt: 6000 },
    { retryAt: 7000, stopAt: 7000 }, { retryAt: 8000, stopAt: 8000 },
  ]
  let last: Report | undefined
  for (const [round, { retryAt, stopAt }] of rounds.entries()) {
    if (!evidence.urls.length) break
    const deadline = started + stopAt
    const remaining = deadline - performance.now()
    if (remaining <= 0) continue
    signal?.throwIfAborted()
    const roundController = new AbortController()
    const request = signal ? AbortSignal.any([signal, roundController.signal]) : roundController.signal
    let timeout = setTimeout(() => roundController.abort(), remaining)
    const stopped = Promise.withResolvers<undefined>()
    const onAbort = () => stopped.resolve(undefined)
    request.addEventListener('abort', onAbort, { once: true })
    try {
      const next = (round + (order === 4 ? 1 : 0)) % evidence.urls.length
      const urls = [...evidence.urls.slice(next), ...evidence.urls.slice(0, next)]
      const read = verify(evidence.manifest, bundle, { mode: 'rpc', tx, urls, signal: request })
      const report = await Promise.race([stopped.promise, read])
      signal?.throwIfAborted()
      if (report && performance.now() < deadline) {
        if (report.stage3.status !== 'UNCONFIRMED') return report
        last = report
        prepareCache()
        const wait = started + retryAt - performance.now()
        if (round < rounds.length - 1 && wait > 0) {
          clearTimeout(timeout)
          timeout = setTimeout(() => roundController.abort(), wait)
          await stopped.promise
        }
      }
    } finally {
      clearTimeout(timeout)
      request.removeEventListener('abort', onAbort)
    }
    prepareCache()
  }
  signal?.throwIfAborted()
  return last ?? verify(evidence.manifest, bundle, { mode: 'offline' })
}

export async function inspect(evidence: Evidence, order: 1 | 4, sample: string, signal?: AbortSignal): Promise<Verification> {
  const name = 'order' + order + '.json',
    tx = evidence.settlements[name]
  const started = performance.now()
  const deadline = started + 8000
  const bundle = await readBefore(sample, deadline, signal)
  const receiptController = new AbortController()
  const receiptSignal = signal ? AbortSignal.any([signal, receiptController.signal]) : receiptController.signal
  let saved: Promise<string | undefined> | undefined
  const prepareCache = () => {
    saved ??= readBefore('cache/' + name, deadline, receiptSignal).catch(() => undefined)
  }
  try {
    const live = await liveReport(evidence, order, bundle, tx, started, prepareCache, signal)
    signal?.throwIfAborted()
    if (live.stage3.status !== 'UNCONFIRMED') return { report: live }
    const localLine = statusLines(live)[3]
    prepareCache()
    const cache = await saved
    signal?.throwIfAborted()
    if (cache === undefined) return { report: live, localLine }
    try {
      const report = await verify(evidence.manifest, bundle, { mode: 'cache', tx, cache })
      const lines = statusLines(report)
      return { report, localLine, chainLine: lines[2], playback: lines[3] }
    } catch {
      return { report: live, localLine }
    }
  } finally {
    receiptController.abort()
  }
}

const tokenAbi = [
  { type: 'function', name: 'paymentToken', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const satisfies Abi

export async function tokenDecimals({ manifest, urls }: Evidence, signal?: AbortSignal) {
  for (const url of urls) {
    signal?.throwIfAborted()
    try {
      const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 4500, fetchOptions: { signal } }) })
      if ((await client.getChainId()) !== manifest.chainId) continue
      const token = await client.readContract({
        address: manifest.settlementVault,
        abi: tokenAbi,
        functionName: 'paymentToken',
      })
      if (token.toLowerCase() !== manifest.mockUSDC.toLowerCase()) continue
      return await client.readContract({ address: token, abi: tokenAbi, functionName: 'decimals' })
    } catch {
      /* Read the next configured endpoint. */
    }
  }
  return null
}
