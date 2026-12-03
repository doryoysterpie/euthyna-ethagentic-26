import { evidenceBundleHash, type RecordDomain } from '@euthyna/shared';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  decodeFunctionData,
  erc20Abi,
  fallback,
  getAddress,
  http,
  isAddressEqual,
  type Abi,
  type Account,
  type Address,
  type Hex,
} from 'viem';
import type { WireAuditBundle } from '../buyer/flow.ts';
import { digestOf, parseSigned } from '../records/wire.ts';
import { domainOf, type Manifest } from './manifest.ts';

// The relayer: builds the five-record settlement envelope from an audit bundle, calls
// SettlementVault.settleOrder, and reads the settlement back from the chain. The RPC URL and the
// manifest are inputs, so the same code runs against a local chain or Sepolia.

export function bundleDomain(bundle: WireAuditBundle): RecordDomain {
  return {
    name: 'SettlementVault',
    version: '1',
    chainId: bundle.domain.chainId,
    verifyingContract: getAddress(bundle.domain.verifyingContract),
  };
}

export function winningQuoteOf(bundle: WireAuditBundle) {
  const domain = bundleDomain(bundle);
  const acceptance = parseSigned('OrderAcceptance', bundle.records.acceptance);
  for (const name of ['alpha', 'beta'] as const) {
    const quote = parseSigned('QuoteEnvelope', bundle.records[name]);
    if (digestOf(domain, 'QuoteEnvelope', quote.message) === acceptance.message.selectedQuoteHash) return { name, quote };
  }
  throw new Error('the acceptance selects neither quote in the bundle');
}

/** The settleOrder argument: five records and five signatures, hashes, addresses, integers and booleans only. */
export function envelopeOf(bundle: WireAuditBundle) {
  return {
    mandate: parseSigned('Mandate', bundle.records.mandate),
    winningQuote: winningQuoteOf(bundle).quote,
    acceptance: parseSigned('OrderAcceptance', bundle.records.acceptance),
    releaseReceipt: parseSigned('ReleaseReceipt', bundle.records.releaseReceipt),
    result: parseSigned('VerificationResult', bundle.records.result),
  };
}

/** evidenceBundleHash recomputed from the bundle with the shared definition. */
export function evidenceOf(bundle: WireAuditBundle): Hex {
  const domain = bundleDomain(bundle);
  const env = envelopeOf(bundle);
  return evidenceBundleHash(
    env.mandate.message.orderId,
    digestOf(domain, 'Mandate', env.mandate.message),
    digestOf(domain, 'QuoteEnvelope', env.winningQuote.message),
    digestOf(domain, 'OrderAcceptance', env.acceptance.message),
    digestOf(domain, 'ReleaseReceipt', env.releaseReceipt.message),
    digestOf(domain, 'VerificationResult', env.result.message),
  );
}

/** One RPC URL, or up to three tried in order: a URL that fails or times out passes the call to the next. */
export type RpcUrls = string | readonly string[];

const urlList = (rpc: RpcUrls): string[] => (typeof rpc === 'string' ? [rpc] : [...rpc]);

function transportFor(rpc: RpcUrls) {
  const urls = urlList(rpc);
  if (urls.length < 1 || urls.length > 3) throw new Error('supply one to three RPC URLs');
  if (urls.length === 1) return http(urls[0]);
  return fallback(urls.map((u) => http(u, { retryCount: 0, timeout: 4500 })), { retryCount: 0 });
}

function chainFor(chainId: number, rpc: RpcUrls) {
  return { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: urlList(rpc) } } } as const;
}

export interface Settlement {
  readonly orderId: Hex;
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly calldata: Hex;
}

export class ChainBehindResult extends Error {}

/**
 * The vault refuses a result whose completedAt is later than block.timestamp, and a node estimates gas
 * against its latest block, which on a public chain is up to one slot behind the clock that signed the
 * result. Polls the latest block until its timestamp reaches completedAt; throws ChainBehindResult after
 * timeoutMs without sending anything.
 */
export async function waitForChainTime(
  pub: { getBlock: (args: { blockTag: 'latest' }) => Promise<{ timestamp: bigint }> },
  notBefore: bigint,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<bigint> {
  const { timeoutMs = 60_000, pollMs = 1_000 } = options;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { timestamp } = await pub.getBlock({ blockTag: 'latest' });
    if (timestamp >= notBefore) return timestamp;
    if (Date.now() + pollMs > deadline) {
      throw new ChainBehindResult(`the latest block is at ${timestamp}, earlier than the result's completedAt ${notBefore}, after ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export async function settle(args: {
  rpcUrl: RpcUrls;
  manifest: Manifest;
  vaultAbi: Abi;
  account: Account;
  bundle: WireAuditBundle;
  chainTime?: { timeoutMs?: number; pollMs?: number };
}): Promise<Settlement> {
  const { rpcUrl, manifest, vaultAbi, account, bundle } = args;
  const expected = domainOf(manifest);
  const domain = bundleDomain(bundle);
  if (domain.chainId !== expected.chainId || !isAddressEqual(domain.verifyingContract, expected.verifyingContract)) {
    throw new Error('the bundle was signed for another chain or vault than the manifest names');
  }
  const pub = createPublicClient({ transport: transportFor(rpcUrl) });
  const chainId = await pub.getChainId();
  if (chainId !== manifest.chainId) throw new Error(`RPC is on chain ${chainId}, the manifest names ${manifest.chainId}`);
  const wallet = createWalletClient({ account, chain: chainFor(chainId, rpcUrl), transport: transportFor(rpcUrl) });
  const env = envelopeOf(bundle);
  await waitForChainTime(pub, env.result.message.completedAt, args.chainTime);
  const txHash = await wallet.writeContract({ address: manifest.settlementVault, abi: vaultAbi, functionName: 'settleOrder', args: [env] });
  const receipt = await pub.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') throw new Error(`settleOrder reverted in ${txHash}`);
  const tx = await pub.getTransaction({ hash: txHash });
  return { orderId: env.mandate.message.orderId, txHash, blockNumber: receipt.blockNumber, calldata: tx.input };
}

export interface ReadBack {
  readonly settled: boolean;
  readonly anchoredEvidence: Hex;
  readonly recomputedEvidence: Hex;
  readonly event: { orderId: Hex; evidenceBundleHash: Hex; payoutRecipient: Address; agreedFee: bigint };
  readonly transfer: { token: Address; from: Address; to: Address; value: bigint };
}

/** Reads the settlement back from the chain: the stored evidence, the event and the token transfer. */
export async function readBack(args: { rpcUrl: RpcUrls; manifest: Manifest; vaultAbi: Abi; bundle: WireAuditBundle; txHash: Hex }): Promise<ReadBack> {
  const { rpcUrl, manifest, vaultAbi, bundle, txHash } = args;
  const pub = createPublicClient({ transport: transportFor(rpcUrl) });
  const orderId = envelopeOf(bundle).mandate.message.orderId;
  const vault = { address: manifest.settlementVault, abi: vaultAbi } as const;
  const settled = (await pub.readContract({ ...vault, functionName: 'settledOrders', args: [orderId] })) as boolean;
  const anchoredEvidence = (await pub.readContract({ ...vault, functionName: 'anchoredEvidence', args: [orderId] })) as Hex;
  const receipt = await pub.getTransactionReceipt({ hash: txHash });

  const events = receipt.logs
    .filter((l) => isAddressEqual(l.address, manifest.settlementVault))
    .map((l) => decodeEventLog({ abi: vaultAbi, data: l.data, topics: l.topics }))
    .filter((e) => e.eventName === 'OrderSettled');
  const transfers = receipt.logs
    .filter((l) => isAddressEqual(l.address, manifest.mockUSDC))
    .map((l) => decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics }))
    .filter((e) => e.eventName === 'Transfer');
  if (events.length !== 1 || transfers.length !== 1) {
    throw new Error(`expected one OrderSettled and one Transfer, found ${events.length} and ${transfers.length}`);
  }
  const e = events[0]?.args as unknown as ReadBack['event'];
  const t = transfers[0]?.args as unknown as { from: Address; to: Address; value: bigint };
  return {
    settled,
    anchoredEvidence,
    recomputedEvidence: evidenceOf(bundle),
    event: e,
    transfer: { token: manifest.mockUSDC, from: t.from, to: t.to, value: t.value },
  };
}

/** The settleOrder call decoded from raw calldata, with bigints as decimal strings, for saving beside the bundle. */
export function decodeSettleCalldata(vaultAbi: Abi, calldata: Hex): { functionName: string; args: unknown } {
  const decoded = decodeFunctionData({ abi: vaultAbi, data: calldata });
  const plain = JSON.parse(JSON.stringify(decoded.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as unknown;
  return { functionName: decoded.functionName, args: plain };
}
