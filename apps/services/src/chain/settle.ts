import { evidenceBundleHash, type RecordDomain } from '@euthyna/shared';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  isAddressEqual,
  type Abi,
  type Account,
  type Address,
  type Hex,
} from 'viem';
import type { WireAuditBundle } from '../buyer/flow.ts';
import { digestOf, parseSigned, signedBy } from '../records/wire.ts';
import { domainOf, type Manifest, type ProviderName } from './manifest.ts';

// The relayer: builds the five-record settlement envelope from an audit bundle, calls
// SettlementVault.settleOrder, and reads the settlement back from the chain. The RPC URL and the
// manifest are inputs, so the same code runs against a local chain or Sepolia. The winner, its payout
// and the fee are taken from the signed records and checked against the manifest's provider pins.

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

/**
 * The provider the signed acceptance selects, checked against the manifest's pins: the selected quote
 * and the result are signed by that provider's pinned signer, the quote names it as providerSigner,
 * and the quote, the acceptance and the result pay its pinned payout recipient.
 */
export function selectedProvider(manifest: Manifest, bundle: WireAuditBundle): { name: ProviderName; payout: Address } {
  const domain = bundleDomain(bundle);
  const { name, quote } = winningQuoteOf(bundle);
  const pin = manifest.providers[name];
  const acceptance = parseSigned('OrderAcceptance', bundle.records.acceptance);
  const result = parseSigned('VerificationResult', bundle.records.result);
  if (!signedBy(domain, 'QuoteEnvelope', quote, pin.signer) || !isAddressEqual(quote.message.providerSigner, pin.signer)) {
    throw new Error('UNTRUSTED_AUTHORITY: the selected quote is not signed by its pinned provider');
  }
  if (!signedBy(domain, 'VerificationResult', result, pin.signer)) throw new Error('UNTRUSTED_AUTHORITY: the result is not signed by the selected provider');
  for (const payout of [quote.message.payoutRecipient, acceptance.message.payoutRecipient, result.message.payoutRecipient]) {
    if (!isAddressEqual(payout, pin.payoutRecipient)) throw new Error('RECIPIENT_MISMATCH: a signed record pays an address other than the pinned payout recipient');
  }
  return { name, payout: pin.payoutRecipient };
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

function chainFor(chainId: number, rpcUrl: string) {
  return { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
}

export interface Settlement {
  readonly orderId: Hex;
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly calldata: Hex;
}

export class ChainBehindResult extends Error {}

/** Settles `work` before the deadline (epoch milliseconds), or rejects with ChainBehindResult at the deadline. */
async function beforeDeadline<T>(deadline: number, timeoutMs: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ChainBehindResult(`the settlement was not ready to send within ${timeoutMs} ms`)), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

/**
 * The vault refuses a result whose completedAt is later than block.timestamp, and a node estimates gas
 * against its latest block, which on a public chain is up to one slot behind the clock that signed the
 * result. Polls the latest block until its timestamp reaches completedAt; throws ChainBehindResult after
 * timeoutMs without sending anything. Each block read is bounded by the deadline, and the deadline is
 * checked after every answer, so an answer that arrives late never authorises a send.
 */
export async function waitForChainTime(
  pub: { getBlock: (args: { blockTag: 'latest' }) => Promise<{ timestamp: bigint }> },
  notBefore: bigint,
  options: { timeoutMs?: number; pollMs?: number; deadline?: number } = {},
): Promise<bigint> {
  const { timeoutMs = 60_000, pollMs = 1_000 } = options;
  const deadline = options.deadline ?? Date.now() + timeoutMs;
  for (;;) {
    const { timestamp } = await beforeDeadline(deadline, timeoutMs, pub.getBlock({ blockTag: 'latest' }));
    if (Date.now() > deadline) {
      throw new ChainBehindResult(`no block at or after the result's completedAt was seen within ${timeoutMs} ms`);
    }
    if (timestamp >= notBefore) return timestamp;
    if (Date.now() + pollMs > deadline) {
      throw new ChainBehindResult(`the latest block is still earlier than the result's completedAt after ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export async function settle(args: {
  rpcUrl: string;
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
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  if (chainId !== manifest.chainId) throw new Error(`RPC is on chain ${chainId}, the manifest names ${manifest.chainId}`);
  if (account.type !== 'local') throw new Error('the relayer account must sign locally');
  const chain = chainFor(chainId, rpcUrl);
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const env = envelopeOf(bundle);
  // One deadline bounds every step from the first block read to the broadcast: the wait for chain
  // time, the simulation, the wallet's preparation reads (nonce, fees, gas estimate) and local signing. It is checked
  // again immediately before eth_sendRawTransaction, the only call that sends.
  const timeoutMs = args.chainTime?.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  await waitForChainTime(pub, env.result.message.completedAt, { ...args.chainTime, timeoutMs, deadline });
  // The call is simulated first so a revert is reported with its decoded error name.
  await beforeDeadline(deadline, timeoutMs, pub.simulateContract({ account, address: manifest.settlementVault, abi: vaultAbi, functionName: 'settleOrder', args: [env] }));
  const data = encodeFunctionData({ abi: vaultAbi, functionName: 'settleOrder', args: [env] });
  const request = await beforeDeadline(deadline, timeoutMs, wallet.prepareTransactionRequest({ account, chain, to: manifest.settlementVault, data }));
  const serializedTransaction = await account.signTransaction(request as Parameters<typeof account.signTransaction>[0]);
  if (Date.now() > deadline) throw new ChainBehindResult(`the settlement was not ready to send within ${timeoutMs} ms`);
  const txHash = await pub.sendRawTransaction({ serializedTransaction });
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
export async function readBack(args: { rpcUrl: string; manifest: Manifest; vaultAbi: Abi; bundle: WireAuditBundle; txHash: Hex }): Promise<ReadBack> {
  const { rpcUrl, manifest, vaultAbi, bundle, txHash } = args;
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const orderId = envelopeOf(bundle).mandate.message.orderId;
  const vault = { address: manifest.settlementVault, abi: vaultAbi } as const;
  // One chain state: the getters are read at the receipt's block, and that block's hash is checked
  // against the receipt before and after the reads, as packages/verifier/src/chain.ts reads them.
  const receipt = await pub.getTransactionReceipt({ hash: txHash });
  const { blockNumber, blockHash } = receipt;
  const canonical = async () => {
    const block = await pub.getBlock({ blockNumber });
    if (block.hash !== blockHash) throw new Error('the receipt block is no longer the canonical block at its height');
  };
  await canonical();
  const settled = (await pub.readContract({ ...vault, functionName: 'settledOrders', args: [orderId], blockNumber })) as boolean;
  const anchoredEvidence = (await pub.readContract({ ...vault, functionName: 'anchoredEvidence', args: [orderId], blockNumber })) as Hex;
  await canonical();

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

/** What a settlement of this bundle must show on chain: the signed order, the winning payout and the agreed fee. */
export interface SettlementExpectation {
  readonly orderId: Hex;
  readonly payout: Address;
  readonly fee: bigint;
}

/**
 * The expectation from the signed records and the manifest's pins: the payout is the selected
 * provider's pinned payout recipient (selectedProvider), and the acceptance's agreed fee must be the
 * winning quote's fee.
 */
export function expectationOf(manifest: Manifest, bundle: WireAuditBundle): SettlementExpectation {
  const env = envelopeOf(bundle);
  const { payout } = selectedProvider(manifest, bundle);
  if (env.acceptance.message.agreedFee !== env.winningQuote.message.fee) throw new Error('FEE_MISMATCH: the agreed fee is not the winning quote\'s fee');
  return { orderId: env.mandate.message.orderId, payout, fee: env.acceptance.message.agreedFee };
}

/** Each read-back fact checked against the signed records, as packages/verifier/src/chain.ts checks the receipt. */
export function settlementChecks(manifest: Manifest, facts: ReadBack, e: SettlementExpectation) {
  return {
    settled: facts.settled,
    anchoredEqualsRecomputed: facts.anchoredEvidence === facts.recomputedEvidence,
    eventEqualsRecomputed: facts.event.evidenceBundleHash === facts.recomputedEvidence,
    eventOrder: facts.event.orderId.toLowerCase() === e.orderId.toLowerCase(),
    eventPayout: isAddressEqual(facts.event.payoutRecipient, e.payout),
    eventFee: facts.event.agreedFee === e.fee,
    transferFromVault: isAddressEqual(facts.transfer.from, manifest.settlementVault),
    transferToPayout: isAddressEqual(facts.transfer.to, e.payout),
    transferFee: facts.transfer.value === e.fee,
  };
}

/** The settleOrder call decoded from raw calldata, with bigints as decimal strings, for saving beside the bundle. */
export function decodeSettleCalldata(vaultAbi: Abi, calldata: Hex): { functionName: string; args: unknown } {
  const decoded = decodeFunctionData({ abi: vaultAbi, data: calldata });
  const plain = JSON.parse(JSON.stringify(decoded.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as unknown;
  return { functionName: decoded.functionName, args: plain };
}
