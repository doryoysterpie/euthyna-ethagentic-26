import {
  createPublicClient, http, encodeFunctionData, decodeFunctionResult, decodeEventLog,
  type Hex, type PublicClient, type RpcTransactionReceipt, type RpcBlock,
} from 'viem'
import { hash } from './input.js'
import { parseIntegerJson } from './json.js'
import { vaultAbi, transferAbi } from './abi.js'
import type { Order } from './local.js'
import { checked, type Failure, type Stage } from './report.js'

const receiptAbi = [...vaultAbi, ...transferAbi] as const
const getters = ['bankAuthority','releaseAuthority','paymentToken','decimals','anchoredEvidence','settledOrders'] as const
type Getter = typeof getters[number]
export interface ReceiptCache {
  chainId: number | bigint
  settlementVault: Hex
  mockUSDC: Hex
  orderId: Hex
  receipt: RpcTransactionReceipt
  block: RpcBlock
  getters: Record<Getter, Hex | null>
}
type ChainResult = { stage: Stage, cache?: ReceiptCache }
const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

export function requireHttpRpcUrl(url: string): void {
  if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) {
    throw Error('Expected an HTTP RPC URL')
  }
}

export function rpcClient(url: string, signal?: AbortSignal): PublicClient {
  requireHttpRpcUrl(url)
  return createPublicClient({ transport: http(url, { retryCount: 0, timeout: 4500, fetchOptions: { signal } }) })
}

function inspect(cache: ReceiptCache, order: Order, tx: Hex, playback: boolean): ChainResult {
  const { m, r, id, winner, evidence } = order
  const { receipt, block } = cache
  const failures: Failure[] = []
  const fee = r.acceptance.message.agreedFee, payout = winner && m.providers[winner].payoutRecipient
  if (cache.chainId !== m.chainId && BigInt(m.chainId) !== cache.chainId) failures.push({ code: 'WRONG_CHAIN', subject: 'chainId' })
  if (!same(receipt.to, m.settlementVault) || !same(cache.settlementVault, m.settlementVault))
    failures.push({ code: 'WRONG_VAULT', subject: 'receipt.to' })
  if (receipt.status !== '0x1' || !same(receipt.transactionHash, tx))
    failures.push({ code: 'TX_FAILED', subject: 'receipt' })
  if (!same(block.hash, receipt.blockHash) || BigInt(block.number!) !== BigInt(receipt.blockNumber) ||
      !block.transactions.some(h => same(h, tx))) failures.push({ code: 'TX_FAILED', subject: 'receipt.blockHash' })
  const logs = receipt.logs.filter(log => !log.removed && same(log.transactionHash, tx) && same(log.blockHash, receipt.blockHash))
  let hasAnchor = false, hasTransfer = false
  for (const log of logs) {
    try {
      const event = decodeEventLog({ abi: receiptAbi, data: log.data, topics: [...log.topics] })
      if (event.eventName === 'OrderSettled') {
        const { args } = event
        hasAnchor ||= same(log.address, m.settlementVault) && same(args.orderId, id) &&
          same(args.evidenceBundleHash, evidence) && same(args.payoutRecipient, payout) && args.agreedFee === fee
      } else if (event.eventName === 'Transfer') {
        const { args } = event
        hasTransfer ||= same(log.address, m.mockUSDC) && same(args.from, m.settlementVault) &&
          same(args.to, payout) && args.value === fee
      }
    } catch { /* Skip logs outside the two settlement event formats. */ }
  }
  if (!hasAnchor) failures.push({ code: 'ANCHOR_HASH_MISMATCH', subject: 'OrderSettled' })
  if (!hasTransfer) failures.push({ code: 'TRANSFER_MISMATCH', subject: 'mockUSDC.Transfer' })
  if (typeof block.timestamp !== 'string' && typeof block.timestamp !== 'bigint') throw new TypeError()
  const timestamp = BigInt(block.timestamp)
  if (timestamp < r.result.message.completedAt || timestamp > r.mandate.message.expiry)
    failures.push({ code: 'BLOCK_TIME_OUT_OF_BOUNDS', subject: 'block.timestamp' })
  for (const key of getters) {
    let value: unknown
    try {
      const data = hash(cache.getters[key], key)
      value = decodeFunctionResult({ abi: vaultAbi, functionName: key, data })
    } catch { /* Report the getter that returned invalid data. */ }
    if (key === 'anchoredEvidence') {
      if (!same(cache.orderId, id) || !same(value, evidence)) failures.push({ code: 'ANCHOR_HASH_MISMATCH', subject: key })
    } else if (key === 'settledOrders') {
      if (!same(cache.orderId, id) || value !== true) failures.push({ code: 'NOT_SETTLED', subject: key })
    } else {
      const valid = key === 'decimals' ? same(cache.mockUSDC, m.mockUSDC) && value === m.paymentTokenDecimals :
        same(value, key === 'paymentToken' ? m.mockUSDC : m[key])
      if (!valid) failures.push({ code: 'GETTER_MISMATCH', subject: key })
    }
  }
  const stage = checked(failures)
  stage.blockNumber = BigInt(receipt.blockNumber).toString()
  if (playback && stage.status === 'PASS') stage.status = 'CACHED'
  return { stage, cache }
}

async function fromRpc(url: string, order: Order, tx: Hex, signal?: AbortSignal): Promise<ChainResult> {
  const client = rpcClient(url, signal), { m, id } = order
  const chainId = await client.getChainId()
  if (chainId !== m.chainId) return { stage: checked([{ code: 'WRONG_CHAIN', subject: 'chainId' }]) }
  const receipt = await client.request({ method: 'eth_getTransactionReceipt', params: [tx] })
  if (!receipt) return { stage: checked([{ code: 'TX_FAILED', subject: 'receipt' }]) }
  const block = await client.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] })
  if (!block || !same(block.hash, receipt.blockHash)) {
    return { stage: checked([{ code: 'TX_FAILED', subject: 'receipt.blockHash' }]) }
  }
  const reads = await Promise.all(getters.map(async key => {
    const args = key === 'settledOrders' || key === 'anchoredEvidence' ? [id] as const : undefined
    const data = encodeFunctionData({ abi: vaultAbi, functionName: key, args })
    const to = key === 'decimals' ? m.mockUSDC : m.settlementVault
    try {
      return [key, await client.request({ method: 'eth_call', params: [{ to, data }, receipt.blockNumber] })] as const
    } catch (error) {
      if (error instanceof Error && /execution reverted/i.test(error.message)) return [key, null] as const
      throw error
    }
  }))
  const canonical = await client.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] })
  if (!canonical || !same(canonical.hash, block.hash)) {
    return { stage: checked([{ code: 'TX_FAILED', subject: 'receipt.blockHash' }]) }
  }
  return inspect({ chainId, settlementVault: m.settlementVault, mockUSDC: m.mockUSDC, orderId: id,
    receipt, block, getters: Object.fromEntries(reads) as ReceiptCache['getters'] }, order, tx, false)
}

export type ChainInput =
  | { mode: 'offline' }
  | { mode: 'cache', tx: Hex, cache: ReceiptCache | string }
  | { mode: 'rpc', tx: Hex, urls: string[], signal?: AbortSignal }

export async function chainStage(order: Order, input: ChainInput): Promise<ChainResult> {
  if (input.mode === 'offline') return { stage: { status: 'UNCONFIRMED', failures: [], reason: 'offline' } }
  if (input.mode === 'cache') {
    try {
      const cache = typeof input.cache === 'string' ? parseIntegerJson(input.cache) as ReceiptCache : input.cache
      return inspect(cache, order, input.tx, true)
    }
    catch { return { stage: { status: 'UNCONFIRMED', failures: [], reason: 'Invalid receipt cache' } } }
  }
  if (input.urls.length < 1 || input.urls.length > 3) throw Error('Supply one to three RPC URLs')
  let fallback: ChainResult | undefined
  for (const url of input.urls) {
    input.signal?.throwIfAborted()
    try {
      const result = await fromRpc(url, order, input.tx, input.signal)
      if (result.stage.failures.some(f => f.code === 'TX_FAILED')) fallback = result
      else if (result.stage.failures.some(f => f.code === 'WRONG_CHAIN')) fallback ??= result
      else return result
    } catch { /* Try the next RPC for the complete settlement block. */ }
  }
  return fallback ?? { stage: { status: 'UNCONFIRMED', failures: [], reason: 'Settlement receipt or block reads unavailable' } }
}
