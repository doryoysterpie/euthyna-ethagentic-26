import { decodeFunctionData, type Hex } from 'viem'
import { parseManifest, parseBundle } from './input.js'
import { feeReport, links, orderContext, signatures } from './local.js'
import { chainStage, rpcClient, type ChainInput, type ReceiptCache } from './chain.js'
import { settlementAbi } from './abi.js'
import type { Report } from './report.js'

export { parseManifest, parseBundle }
export { statusLines } from './report.js'
export type { Report, Stage, Failure } from './report.js'
export type { ChainInput, ReceiptCache } from './chain.js'

export async function verify(manifest: unknown, bundle: unknown, chain: ChainInput, saveCache?: (cache: ReceiptCache) => void): Promise<Report> {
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
