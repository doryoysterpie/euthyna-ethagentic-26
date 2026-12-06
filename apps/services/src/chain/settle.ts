import { secp256k1 } from '@noble/curves/secp256k1';
import { evidenceBundleHash, sameAddress, strictAddress, strictAddressWord, type RecordDomain } from '@euthyna/shared';
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeAbiParameters,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAbiItem,
  hexToBytes,
  http,
  keccak256,
  serializeTransaction,
  slice,
  toHex,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
  type TransactionSerializable,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { WireAuditBundle } from '../buyer/flow.ts';
import { digestOf, parseSigned } from '../records/wire.ts';
import { InvalidArtifact } from './contracts.ts';
import { domainOf, parseManifest, type Manifest } from './manifest.ts';
import { PINNED_ABI } from '@euthyna/shared';
import { pinnedAbi } from './pinned-abi.ts';
import { localStages, passed, requireManifest, type LocalStages } from './verifier.ts';

// The relayer: builds the five-record settlement envelope from an audit bundle, calls
// SettlementVault.settleOrder, and reads the settlement back from the chain. The RPC URL and the
// manifest are inputs, so the same code runs against a local chain or Sepolia. Before anything is
// read from the chain, the bundle and the manifest must pass verifyctl's Stages 1 and 2
// (src/chain/verifier.ts); otherwise LocalChecksFailed is thrown and nothing is sent.

/** Signs a 32-byte digest synchronously: one secp256k1 signature, with no I/O and nothing awaited. */
export type DigestSigner = (digest: Hex) => { r: Hex; s: Hex; yParity: number };

/** The relayer's signer: RFC 6979 secp256k1 with a low s, as viem's local accounts sign. */
export function keySigner(privateKey: Hex): DigestSigner {
  const key = hexToBytes(privateKey);
  return (digest) => {
    const sig = secp256k1.sign(hexToBytes(digest), key, { lowS: true });
    return { r: toHex(sig.r, { size: 32 }), s: toHex(sig.s, { size: 32 }), yParity: sig.recovery };
  };
}

export function bundleDomain(bundle: WireAuditBundle): RecordDomain {
  return {
    name: 'SettlementVault',
    version: '1',
    chainId: bundle.domain.chainId,
    // The one strict reader (packages/shared/src/address.ts): a bad mixed-case checksum and zero are refused.
    verifyingContract: strictAddress(bundle.domain.verifyingContract, 'bundle.domain.verifyingContract: expected address'),
  };
}

/** The quote the acceptance selects. Both quotes are read by the record reader first, so a malformed losing quote is refused too. */
export function winningQuoteOf(bundle: WireAuditBundle) {
  const domain = bundleDomain(bundle);
  const acceptance = parseSigned('OrderAcceptance', bundle.records.acceptance);
  const quotes = (['alpha', 'beta'] as const).map((name) => ({ name, quote: parseSigned('QuoteEnvelope', bundle.records[name]) }));
  for (const { name, quote } of quotes) {
    if (digestOf(domain, 'QuoteEnvelope', quote.message) === acceptance.message.selectedQuoteHash) return { name, quote };
  }
  throw new Error('the acceptance selects neither quote in the bundle');
}

/** Thrown when verifyctl's Stage 1 or 2 fails on the bundle and the manifest; it names the failing codes and record paths. */
export class LocalChecksFailed extends Error {}

/** Runs verifyctl's Stages 1 and 2 on the bundle and the manifest, and throws LocalChecksFailed unless both pass. */
export async function requireLocalStages(manifest: Manifest, bundle: WireAuditBundle): Promise<LocalStages> {
  const stages = await localStages(requireManifest(manifest, 'requireLocalStages'), JSON.stringify(bundle));
  if (!passed(stages)) {
    const [label, stage] = stages.stage1.status === 'PASS' ? ['Stage 2', stages.stage2] : ['Stage 1', stages.stage1];
    throw new LocalChecksFailed(`verifyctl ${label} fails: ${stage.failures.map((f) => `${f.code} ${f.subject}`).join(', ')}`);
  }
  return stages;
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

/**
 * Milliseconds on the process's monotonic clock. Every deadline in this module is read from it, never
 * from the wall clock, so a wall-clock step forward or backward neither shortens nor lengthens a wait.
 */
export function monotonicMs(): number {
  return performance.now();
}

/**
 * Calls `fire` once monotonicMs() has reached `deadline`. A timer rounds its delay to whole
 * milliseconds and can wake before the deadline, so one that wakes early is set again for the rest.
 * Returns a function that cancels it.
 */
function atDeadline(deadline: number, fire: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  const check = (): void => {
    const left = deadline - monotonicMs();
    if (left <= 0) fire();
    else timer = setTimeout(check, Math.ceil(left));
  };
  check();
  return () => clearTimeout(timer);
}

/**
 * Settles `work` before the deadline (monotonicMs milliseconds), or rejects with ChainBehindResult(message)
 * at the deadline, never before it. A failure of `work` at or after the deadline (an aborted request)
 * is reported as that ChainBehindResult too.
 */
async function beforeDeadline<T>(deadline: number, message: string, work: Promise<T>): Promise<T> {
  let cancel: () => void = () => undefined;
  const late = new Promise<never>((_, reject) => {
    cancel = atDeadline(deadline, () => reject(new ChainBehindResult(message)));
  });
  const bounded = work.catch((err: unknown) => {
    throw monotonicMs() >= deadline ? new ChainBehindResult(message) : err;
  });
  try {
    return await Promise.race([bounded, late]);
  } finally {
    cancel();
    bounded.catch(() => undefined);
  }
}

/**
 * The vault refuses a result whose completedAt is later than block.timestamp, and a node estimates gas
 * against its latest block, which on a public chain is up to one slot behind the clock that signed the
 * result. Polls the latest block until its timestamp reaches completedAt; throws ChainBehindResult after
 * timeoutMs without sending anything. The deadline is checked immediately before every block read
 * starts and after every answer, and each read is bounded by it, so no read starts after the deadline
 * and an answer that arrives late never authorises a send. Every exit at the deadline gives one
 * message, whichever check reaches it first.
 */
export async function waitForChainTime(
  pub: { getBlock: (args: { blockTag: 'latest' }) => Promise<{ timestamp: bigint }> },
  notBefore: bigint,
  options: { timeoutMs?: number; pollMs?: number; deadline?: number } = {},
): Promise<bigint> {
  const { timeoutMs = 60_000, pollMs = 1_000 } = options;
  const deadline = options.deadline ?? monotonicMs() + timeoutMs;
  const behind = `no block at or after the result's completedAt was seen within ${timeoutMs} ms`;
  for (;;) {
    if (monotonicMs() >= deadline) throw new ChainBehindResult(behind);
    const { timestamp } = await beforeDeadline(deadline, behind, pub.getBlock({ blockTag: 'latest' }));
    if (monotonicMs() > deadline) throw new ChainBehindResult(behind);
    if (timestamp >= notBefore) return timestamp;
    const remaining = deadline - monotonicMs();
    if (remaining <= 0) throw new ChainBehindResult(behind);
    const wake = monotonicMs() + Math.min(pollMs, remaining);
    await new Promise<void>((r) => { atDeadline(wake, r); });
  }
}

/** settleOrder's full signature: the SettlementEnvelope of five signed records. */
/**
 * The vault ABI every settle, read-back and calldata decode uses: the pinned SettlementVault ABI
 * (packages/shared/src/pinned-abi.ts, from the forge build of the source), returned once the artifact
 * holds exactly its entries (pinnedAbi). The artifact's entries are compared with it and never merged
 * into it, so an error, event or function the artifact adds, one sharing a getter's name included, is
 * InvalidArtifact before the chain is read, and no lookup after the broadcast can resolve to it.
 */
export function vaultInterface(abi: unknown): Abi {
  return pinnedAbi(abi, 'SettlementVault') as unknown as Abi;
}

/** A settle input that is malformed: the message names the input, never its value. */
export class InvalidSettleInput extends Error {}

/**
 * settle's inputs other than the vault ABI and the bundle, each checked before anything is read or
 * sent: the RPC URL as an http or https URL, the relayer key as 32 bytes of hex that make a valid
 * secp256k1 key, the manifest as the verifier reads it, and the chain-time options as positive safe
 * integers when given, and onSigned, onDeadlineStart and signDigest as functions when given. The vault ABI is checked by vaultInterface and the bundle by verifyctl's
 * Stages 1 and 2 (requireLocalStages), also before the first request.
 */
export function checkSettleInputs(args: { rpcUrl: unknown; manifest: unknown; relayerKey: unknown; chainTime?: unknown; onSigned?: unknown; onDeadlineStart?: unknown; signDigest?: unknown }): Manifest {
  let urlOk = false;
  try {
    urlOk = typeof args.rpcUrl === 'string' && ['http:', 'https:'].includes(new URL(args.rpcUrl).protocol);
  } catch {
    urlOk = false;
  }
  if (!urlOk) throw new InvalidSettleInput('settle: the RPC URL is not an http or https URL');
  let keyOk = false;
  try {
    keyOk = typeof args.relayerKey === 'string' && /^0x[0-9a-fA-F]{64}$/.test(args.relayerKey) && privateKeyToAccount(args.relayerKey as Hex).address.length === 42;
  } catch {
    keyOk = false;
  }
  if (!keyOk) throw new InvalidSettleInput('settle: the relayer key is not a valid 32-byte secp256k1 key');
  let manifest: Manifest;
  try {
    manifest = parseManifest(args.manifest);
  } catch {
    throw new InvalidSettleInput('settle: the manifest is not a valid manifest');
  }
  const t = args.chainTime;
  if (t !== undefined) {
    const positive = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v > 0);
    if (typeof t !== 'object' || t === null || !positive((t as { timeoutMs?: unknown }).timeoutMs) || !positive((t as { pollMs?: unknown }).pollMs)) {
      throw new InvalidSettleInput('settle: the chain-time options are not positive integers');
    }
  }
  // Each callback is a function when given, so a malformed one fails here, not after the broadcast.
  for (const name of ['onSigned', 'onDeadlineStart', 'signDigest'] as const) {
    if (args[name] !== undefined && typeof args[name] !== 'function') throw new InvalidSettleInput(`settle: ${name} is not a function`);
  }
  return manifest;
}

export async function settle(args: {
  rpcUrl: string;
  manifest: Manifest;
  vaultAbi: Abi;
  relayerKey: Hex;
  bundle: WireAuditBundle;
  chainTime?: { timeoutMs?: number; pollMs?: number };
  /**
   * Called with the signed transaction's hash once it is signed and before the final deadline check,
   * so the caller can report it whatever follows; a hash reported this way may never be broadcast.
   */
  onSigned?: (txHash: Hex) => void;
  /**
   * Called once with the monotonicMs() reading the deadline is counted from, as the deadline is set,
   * so a caller can measure any exit against the deadline's own start.
   */
  onDeadlineStart?: (startMs: number) => void;
  /** Signs the transaction digest; by default keySigner(relayerKey). Tests supply a stand-in. */
  signDigest?: DigestSigner;
}): Promise<Settlement> {
  const { rpcUrl, relayerKey, bundle } = args;
  // Every input is checked before the first request: the URL, the key, the manifest and the options
  // (checkSettleInputs), every vault entry this run uses, the getters read after the broadcast
  // included (vaultInterface), and the bundle against the manifest (requireLocalStages, below). Both
  // quotes are read strictly, by the verifier's parser and then by the record reader (envelopeOf): the
  // losing quote is refused like the winning one, though only the winning one is sent to the vault.
  const manifest = checkSettleInputs(args);
  const vaultAbi = vaultInterface(args.vaultAbi);
  const account = privateKeyToAccount(relayerKey);
  const signDigest = args.signDigest ?? keySigner(relayerKey);
  await requireLocalStages(manifest, bundle);
  const expected = domainOf(manifest);
  const domain = bundleDomain(bundle);
  if (domain.chainId !== expected.chainId || !sameAddress(domain.verifyingContract, expected.verifyingContract)) {
    throw new Error('the bundle was signed for another chain or vault than the manifest names');
  }
  // The records are parsed before the first request, so a field the wire reader refuses sends nothing.
  const env = envelopeOf(bundle);
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  if (chainId !== manifest.chainId) throw new Error(`RPC is on chain ${chainId}, the manifest names ${manifest.chainId}`);
  const chain = chainFor(chainId, rpcUrl);
  // One deadline bounds every step from the first block read to the broadcast: the wait for chain
  // time, the simulation and the wallet's preparation reads (nonce, fees, gas estimate), each raced
  // against the deadline. Every read in that path goes through a transport that checks the deadline
  // immediately before each request starts, with an AbortSignal fired when the path is left, at the
  // deadline or before it. Signing is one synchronous call: the deadline is checked, then the digest
  // is signed, with nothing awaited between them. The hash is then reported, and the final deadline
  // check and eth_sendRawTransaction, the only call that sends, run as one synchronous step.
  const timeoutMs = args.chainTime?.timeoutMs ?? 60_000;
  const deadlineStart = monotonicMs();
  const deadline = deadlineStart + timeoutMs;
  args.onDeadlineStart?.(deadlineStart);
  const notReady = `the settlement was not ready to send within ${timeoutMs} ms`;
  const stop = new AbortController();
  let serializedTransaction: Hex;
  try {
    const inner = http(rpcUrl, { fetchOptions: { signal: stop.signal }, retryCount: 0 })({ chain, retryCount: 0 });
    const bounded = custom(
      {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          if (monotonicMs() >= deadline || stop.signal.aborted) throw new ChainBehindResult(notReady);
          return inner.request({ method, params } as Parameters<typeof inner.request>[0]);
        },
      },
      { retryCount: 0 },
    );
    const reader = createPublicClient({ transport: bounded });
    const wallet = createWalletClient({ account, chain, transport: bounded });
    const now = await waitForChainTime(reader, env.result.message.completedAt, { ...args.chainTime, timeoutMs, deadline });
    // SettlementVault refuses a block past the mandate's expiry; nothing is simulated or sent for one.
    if (now > env.mandate.message.expiry) throw new Error("the chain's latest block is past the mandate's expiry");
    // The call is simulated first so a revert is reported with its decoded error name.
    await beforeDeadline(deadline, notReady, reader.simulateContract({ account, address: manifest.settlementVault, abi: vaultAbi, functionName: 'settleOrder', args: [env] }));
    const data = encodeFunctionData({ abi: vaultAbi, functionName: 'settleOrder', args: [env] });
    const request = await beforeDeadline(deadline, notReady, wallet.prepareTransactionRequest({ account, chain, to: manifest.settlementVault, data }));
    const unsigned = serializeTransaction(request as TransactionSerializable);
    const digest = keccak256(unsigned);
    if (monotonicMs() >= deadline || stop.signal.aborted) throw new ChainBehindResult(notReady);
    serializedTransaction = serializeTransaction(request as TransactionSerializable, signDigest(digest));
  } finally {
    // Every exit from the bounded path, at the deadline or before it, aborts what it left running,
    // so no read starts after it.
    stop.abort();
  }
  // The hash is the signed transaction's own; the node's answer is compared with it and never used.
  const txHash = keccak256(serializedTransaction);
  args.onSigned?.(txHash);
  if (monotonicMs() >= deadline) throw new ChainBehindResult(notReady);
  const broadcast = pub.sendRawTransaction({ serializedTransaction });
  const answered = await broadcast;
  if (typeof answered !== 'string' || answered.toLowerCase() !== txHash) {
    throw new Error("the node answered the broadcast with a hash other than the signed transaction's");
  }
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
  // The manifest and the ABI are checked before the first request; only the parsed manifest is used.
  const manifest = requireManifest(args.manifest, 'readBack');
  const { rpcUrl, bundle, txHash } = args;
  const vaultAbi = vaultInterface(args.vaultAbi);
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

  // Each log's emitter is read by the one strict reader: one it refuses is neither contract's log.
  const events = receipt.logs
    .filter((l) => sameAddress(l.address, manifest.settlementVault))
    .map((l) => ({ log: l, ...decodeEventLog({ abi: vaultAbi, data: l.data, topics: l.topics }) }))
    .filter((e) => e.eventName === 'OrderSettled');
  const transfers = receipt.logs
    .filter((l) => sameAddress(l.address, manifest.mockUSDC))
    .map((l) => ({ log: l, ...decodeEventLog({ abi: PINNED_ABI.MockUSDC, data: l.data, topics: l.topics }) }))
    .filter((e) => e.eventName === 'Transfer');
  if (events.length !== 1 || transfers.length !== 1) {
    throw new Error(`expected one OrderSettled and one Transfer, found ${events.length} and ${transfers.length}`);
  }
  const e = events[0]?.args as unknown as ReadBack['event'];
  const t = transfers[0]?.args as unknown as { value: bigint };
  // The addresses returned, which the order runner writes to settlement.json, are read from the log's
  // raw words by the one strict word reader, since viem drops a word's upper 12 bytes; the message is
  // fixed and never quotes the value. OrderSettled's data is evidenceBundleHash, payoutRecipient, agreedFee.
  const [, payoutWord] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }], events[0]!.log.data);
  const payoutRecipient = strictAddressWord(payoutWord, 'the read-back payout recipient is not an address');
  const [, fromWord, toWord] = transfers[0]!.log.topics;
  const from = strictAddressWord(fromWord, 'the read-back transfer sender is not an address');
  const to = strictAddressWord(toWord, 'the read-back transfer recipient is not an address');
  return {
    settled,
    anchoredEvidence,
    recomputedEvidence: evidenceOf(bundle),
    event: { ...e, payoutRecipient },
    transfer: { token: manifest.mockUSDC, from, to, value: t.value },
  };
}

/** What a settlement of this bundle must show on chain: the signed order, the winning payout and the agreed fee. */
export interface SettlementExpectation {
  readonly orderId: Hex;
  readonly payout: Address;
  readonly fee: bigint;
}

/**
 * The expectation from the signed records: the selected provider's pinned payout recipient and the
 * acceptance's agreed fee. It relies on the records only after requireLocalStages has passed.
 */
export function expectationOf(manifest: Manifest, bundle: WireAuditBundle): SettlementExpectation {
  const m = requireManifest(manifest, 'expectationOf');
  const env = envelopeOf(bundle);
  const { name } = winningQuoteOf(bundle);
  return { orderId: env.mandate.message.orderId, payout: m.providers[name].payoutRecipient, fee: env.acceptance.message.agreedFee };
}

/**
 * Each read-back fact checked against the signed records, as packages/verifier/src/chain.ts checks the
 * receipt. Every address is read by the one strict reader first; one it refuses fails its check.
 */
export function settlementChecks(manifest: Manifest, facts: ReadBack, e: SettlementExpectation) {
  const m = requireManifest(manifest, 'settlementChecks');
  return {
    settled: facts.settled,
    anchoredEqualsRecomputed: facts.anchoredEvidence === facts.recomputedEvidence,
    eventEqualsRecomputed: facts.event.evidenceBundleHash === facts.recomputedEvidence,
    eventOrder: facts.event.orderId.toLowerCase() === e.orderId.toLowerCase(),
    eventPayout: sameAddress(facts.event.payoutRecipient, e.payout),
    eventFee: facts.event.agreedFee === e.fee,
    transferToken: sameAddress(facts.transfer.token, m.mockUSDC),
    transferFromVault: sameAddress(facts.transfer.from, m.settlementVault),
    transferToPayout: sameAddress(facts.transfer.to, e.payout),
    transferFee: facts.transfer.value === e.fee,
  };
}

/**
 * The settleOrder call decoded from raw calldata, with bigints as decimal strings, for saving beside the
 * bundle. Every address is read from its raw word by the one strict word reader: a zero address, or a
 * word whose upper 12 bytes are not zero, is refused with a message that names the field, never the value.
 */
export function decodeSettleCalldata(vaultAbi: Abi, calldata: Hex): { functionName: string; args: unknown } {
  const abi = vaultInterface(vaultAbi);
  const { functionName, args } = decodeFunctionData({ abi, data: calldata });
  if (args === undefined) return { functionName, args: decimalStrings(args) };
  const { inputs } = getAbiItem({ abi, name: slice(calldata, 0, 4) }) as AbiFunction;
  const words = decodeAbiParameters(inputs.map(addressesAsWords), slice(calldata, 4)) as readonly unknown[];
  return { functionName, args: decimalStrings(inputs.map((p, i) => readAddressWords(p, words[i], p.name ?? ''))) };
}

/** The components of a tuple parameter, or undefined for any other type. */
function componentsOf(p: AbiParameter): readonly AbiParameter[] | undefined {
  return 'components' in p ? (p.components as readonly AbiParameter[]) : undefined;
}

/** The parameter with every address typed as bytes32, so that decoding keeps the whole word. */
function addressesAsWords(p: AbiParameter): AbiParameter {
  const components = componentsOf(p);
  if (components !== undefined) return { ...p, components: components.map(addressesAsWords) } as AbiParameter;
  return p.type === 'address' ? { ...p, type: 'bytes32' } : p;
}

/** A value decoded with addressesAsWords(p), each address word read by strictAddressWord. */
function readAddressWords(p: AbiParameter, value: unknown, path: string): unknown {
  const components = componentsOf(p);
  if (components !== undefined) {
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(components.map((c) => [c.name!, readAddressWords(c, fields[c.name!], `${path}.${c.name}`)]));
  }
  return p.type === 'address' ? strictAddressWord(value, `the settlement calldata's ${path} is not an address`) : value;
}

/** A copy of decoded ABI values with each bigint written as its decimal string; read from no text. */
function decimalStrings(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(decimalStrings);
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decimalStrings(x)]));
  return v;
}
