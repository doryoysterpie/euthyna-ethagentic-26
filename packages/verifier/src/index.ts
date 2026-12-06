import { decodeFunctionData, formatUnits, type Hex } from 'viem'
import { parseManifest, parseBundle } from './input.js'
import { feeReport, links, orderContext, signatures } from './local.js'
import { chainStage, rpcClient, type ChainInput, type ReceiptCache } from './chain.js'
import { settlementAbi } from './abi.js'
import { parseIntegerJson } from './json.js'
import { checked, type Report } from './report.js'
import {
  assertSingleTrustRoot,
  parseBundleV2,
  parseManifestChoice,
  parseManifestV2,
  verifyV2,
} from './v2/index.js'

export { parseManifest, parseBundle }
export { parseManifestChoice, parseManifestV2, parseBundleV2, assertSingleTrustRoot }
export { statusLines } from './report.js'
export type { Report, Stage, Failure } from './report.js'
export type { ChainInput, ReceiptCache } from './chain.js'

function isV2Bundle(bundle: unknown): boolean {
  const parsed = typeof bundle === 'string' ? parseIntegerJson(bundle) : bundle
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const obj = parsed as Record<string, unknown>
  const domain = obj.domain
  if (domain && typeof domain === 'object' && !Array.isArray(domain) && (domain as Record<string, unknown>).name === 'EvidenceVault') {
    return true
  }
  if (Object.hasOwn(obj, 'family')) return true
  const recs = obj.records
  if (recs && typeof recs === 'object' && !Array.isArray(recs)) {
    const r = recs as Record<string, unknown>
    if (Object.hasOwn(r, 'actionRecord') || Object.hasOwn(r, 'countersign')) return true
    const m = r.mandate
    if (m && typeof m === 'object' && !Array.isArray(m)) {
      const msg = (m as Record<string, unknown>).message
      if (msg && typeof msg === 'object' && !Array.isArray(msg) && Object.hasOwn(msg, 'taskId')) return true
    }
  }
  return false
}

function isV2ManifestInput(manifest: unknown): boolean {
  const parsed = typeof manifest === 'string' ? parseIntegerJson(manifest) : manifest
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  return Object.hasOwn(parsed, 'evidenceVault') || Object.hasOwn(parsed, 'institutionAuthority')
}

export async function verify(
  manifest: unknown,
  bundle: unknown,
  chain: ChainInput,
  saveCache?: (cache: ReceiptCache) => void,
): Promise<Report> {
  if (isV2Bundle(bundle)) {
    const manifestChoice = parseManifestChoice(manifest)
    const bundleV2 = parseBundleV2(bundle)
    const reason = chain.mode === 'offline' ? 'offline' : 'v2 chain verification out of scope'
    return verifyV2(manifestChoice, bundleV2, reason)
  }
  if (isV2ManifestInput(manifest)) {
    parseManifestV2(manifest)
    const b = parseBundle(bundle)
    const fees = Object.fromEntries(
      Object.entries({
        maxFee: b.records.mandate.message.maxFee,
        alphaFee: b.records.alpha.message.fee,
        betaFee: b.records.beta.message.fee,
        agreedFee: b.records.acceptance.message.agreedFee,
        invoicedFee: b.records.result.message.invoicedFee,
      }).map(([k, n]) => [k, { baseUnits: n.toString(), formatted: formatUnits(n, 6) }]),
    )
    return {
      stage1: checked([{ code: 'WRONG_MANIFEST', subject: 'manifest' }]),
      stage2: checked([]),
      stage3: { status: 'UNCONFIRMED', failures: [], reason: chain.mode === 'offline' ? 'offline' : 'wrong manifest' },
      fees,
    }
  }
  const order = orderContext(parseManifest(manifest), parseBundle(bundle))
  const [stage1, chainResult] = await Promise.all([signatures(order), chainStage(order, chain)])
  const stage2 = links(order)
  if (chain.mode === 'rpc' && chainResult.cache) saveCache?.(chainResult.cache)
  return { stage1, stage2, stage3: chainResult.stage, fees: feeReport(order) }
}

export async function decodeSettlement(tx: Hex, url: string) {
  const transaction = await rpcClient(url).getTransaction({ hash: tx })
  const { args } = decodeFunctionData({ abi: settlementAbi, data: transaction.input })
  return args[0]
}
