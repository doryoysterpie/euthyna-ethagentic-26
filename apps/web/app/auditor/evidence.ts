import { createPublicClient, http, type Abi, type Hex } from 'viem'
import { parseManifest, statusLines, verify, type Report } from '@euthyna/verifier'

const directory = process.env.NEXT_PUBLIC_BASE_PATH + '/evidence/'
export async function file(name: string) {
  const response = await fetch(directory + name, { redirect: 'error' })
  if (!response.ok) throw Error('Could not load ' + name)
  return response.text()
}
export async function loadEvidence() {
  const [rawManifest, rawRpc, rawSettlements] = await Promise.all(
    ['manifest.json', 'rpc.json', 'settlements.json'].map(file),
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
export async function inspect(evidence: Evidence, order: 1 | 4, sample: string, signal?: AbortSignal): Promise<Verification> {
  const name = 'order' + order + '.json',
    tx = evidence.settlements[name]
  const bundle = await file(sample)
  signal?.throwIfAborted()
  const rpc = { mode: 'rpc' as const, tx, urls: evidence.urls, signal }
  let live = await verify(evidence.manifest, bundle, evidence.urls.length ? rpc : { mode: 'offline' })
  signal?.throwIfAborted()
  let next = 0
  for (const delay of [1000, 2000, 4000]) {
    if (live.stage3.status !== 'UNCONFIRMED' || !evidence.urls.length) break
    await new Promise(resolve => setTimeout(resolve, delay))
    signal?.throwIfAborted()
    next = (next + 1) % evidence.urls.length
    const urls = [...evidence.urls.slice(next), ...evidence.urls.slice(0, next)]
    live = await verify(evidence.manifest, bundle, { ...rpc, urls })
    signal?.throwIfAborted()
  }
  if (live.stage3.status !== 'UNCONFIRMED') return { report: live }
  const localLine = statusLines(live)[3]
  try {
    const cache = await file('cache/' + name)
    const report = await verify(evidence.manifest, bundle, { mode: 'cache', tx, cache })
    const lines = statusLines(report)
    return { report, localLine, chainLine: lines[2], playback: lines[3] }
  } catch {
    return { report: live, localLine }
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
