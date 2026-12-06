// The relayer against a stub JSON-RPC node: one deadline bounds the whole path from the first block
// read to the broadcast, wallet preparation reads included, and the read-back reads the getters at the
// receipt's block and rechecks that block's hash.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { strictAddress } from '@euthyna/shared';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, keccak256, type Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { runOrder, type WireAuditBundle } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { InvalidArtifact, loadArtifact } from '../src/chain/contracts.ts';
import { pinsOf, type Manifest } from '../src/chain/manifest.ts';
import { ChainBehindResult, decodeSettleCalldata, envelopeOf, keySigner, monotonicMs, readBack, requireLocalStages, settle, waitForChainTime, winningQuoteOf } from '../src/chain/settle.ts';
import { parseSigned, WireError } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { startWorld } from './world.ts';

const vaultAbi = loadArtifact(resolve(import.meta.dirname, '../../../contracts/out'), 'SettlementVault').abi;

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let bundle: WireAuditBundle;
let manifest: Manifest;

before(async () => {
  w = await startWorld();
  const store = openStore(':memory:');
  migrateBuyerStore(store);
  const { orderId } = w.newOrder();
  const out = await runOrder({ domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store }, orderId as Hex);
  if (out.outcome !== 'SETTLEABLE') throw new Error('the order did not reach SETTLEABLE');
  bundle = out.bundle;
  const word = (c: string) => `0x${c.repeat(40)}` as Hex;
  manifest = {
    chainId: bundle.domain.chainId,
    settlementVault: bundle.domain.verifyingContract as Hex,
    mockUSDC: word('6'),
    paymentTokenDecimals: 6,
    bankAuthority: w.pinned.bankAuthority,
    releaseAuthority: w.pinned.releaseAuthority,
    buyerAgent: w.pinned.buyerAgent,
    providers: pinsOf(w.pinned),
  };
});
after(() => w?.close());

const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
const BLOCK = 16n;
const hashOf = (c: string) => `0x${c.repeat(64)}`;

/** The result's completedAt and the mandate's expiry, the bounds SettlementVault puts on block.timestamp. */
const completedAt = () => parseSigned('VerificationResult', bundle.records.result).message.completedAt;
const mandateExpiry = () => parseSigned('Mandate', bundle.records.mandate).message.expiry;

/** A block at `timestamp`, by default the result's completedAt, inside the bounds SettlementVault applies. */
function block(hash: string, timestamp: bigint = completedAt()) {
  return {
    number: hex(BLOCK), hash, parentHash: hashOf('0'), timestamp: hex(timestamp), baseFeePerGas: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0',
    difficulty: '0x0', extraData: '0x', logsBloom: `0x${'0'.repeat(512)}`, miner: `0x${'0'.repeat(40)}`, mixHash: hashOf('0'), nonce: '0x0000000000000000',
    receiptsRoot: hashOf('0'), sha3Uncles: hashOf('0'), size: '0x1', stateRoot: hashOf('0'), totalDifficulty: '0x0', transactions: [], transactionsRoot: hashOf('0'), uncles: [],
  };
}

/** A JSON-RPC node: `answer` returns a result, or a delay and a result; every request is recorded. */
function node(answer: (method: string, params: unknown[]) => unknown | { delayMs: number; result: unknown }): Promise<{ url: string; server: Server; calls: { method: string; params: unknown[] }[] }> {
  const calls: { method: string; params: unknown[] }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params: unknown[] };
    calls.push({ method: r.method, params: r.params });
    const a = answer(r.method, r.params) as { delayMs?: number; result?: unknown } | undefined;
    const delayed = typeof a === 'object' && a !== null && 'delayMs' in a;
    if (delayed) await new Promise((ok) => setTimeout(ok, a.delayMs));
    const result = delayed ? a.result : a;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'unsupported' } } : { jsonrpc: '2.0', id: r.id, result }));
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls })));
}

const PREPARATION = new Set(['eth_estimateGas', 'eth_getTransactionCount', 'eth_maxPriorityFeePerGas', 'eth_gasPrice', 'eth_feeHistory']);

test('a block on time and wallet preparation reads 2,600 ms slow against a 1,000 ms deadline: ChainBehindResult at the deadline, and no eth_sendRawTransaction ever arrives', async () => {
  let firstBlock = 0;
  const n = await node((method) => {
    if (method === 'eth_getBlockByNumber' && firstBlock === 0) firstBlock = monotonicMs();
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return { delayMs: 2_600, result: '0x30000' };
    if (method === 'eth_getTransactionCount') return { delayMs: 2_600, result: '0x0' };
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return { delayMs: 2_600, result: '0x1' };
    if (method === 'eth_sendRawTransaction') return hashOf('b');
    return undefined;
  });
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 } }),
      (err: unknown) => err instanceof ChainBehindResult && /not ready to send within 1000 ms/.test(err.message),
    );
    const elapsed = monotonicMs() - firstBlock;
    assert.notEqual(firstBlock, 0, 'no block was read');
    assert.ok(n.calls.some((c) => PREPARATION.has(c.method)), 'no preparation read was made');
    assert.ok(elapsed < 2_000, `the relayer waited ${elapsed} ms after the first block read, past the 1,000 ms deadline`);
    await new Promise((ok) => setTimeout(ok, 6_000));
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0, 'a transaction was broadcast after the deadline');
  } finally {
    n.server.close();
  }
});

test('a block read still outstanding at the deadline: ChainBehindResult names the chain as behind the result when the deadline passes, the read is still unanswered then, and nothing is simulated, prepared or sent', async () => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((ok) => { release = ok; });
  let answered = false;
  let firstBlock = 0;
  let deadlineStart: number | undefined;
  const written = Promise.withResolvers<void>();
  const n = await node(() => undefined);
  n.server.removeAllListeners('request');
  n.server.on('request', async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params: unknown[] };
    n.calls.push({ method: r.method, params: r.params });
    let result: unknown;
    if (r.method === 'eth_chainId') {
      // Preflight before settle's deadline starts takes 1,200 ms, longer than the deadline itself.
      await new Promise((ok) => setTimeout(ok, 1_200));
      result = hex(manifest.chainId);
    } else if (r.method === 'eth_getBlockByNumber') {
      if (firstBlock === 0) firstBlock = monotonicMs();
      await held;
      answered = true;
      result = { ...block(hashOf('a')), timestamp: '0x0' };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'unsupported' } } : { jsonrpc: '2.0', id: r.id, result }), () => { if (answered) written.resolve(); });
  });
  try {
    await assert.rejects(
      settle({
        rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 },
        onDeadlineStart: (startMs) => { deadlineStart = startMs; },
      }),
      (err: unknown) => err instanceof ChainBehindResult && /^no block at or after the result's completedAt was seen within 1000 ms$/.test(err.message),
    );
    // The stopwatch is settle's own deadline start, so the full 1,000 ms is required.
    const gaveUp = monotonicMs();
    assert.notEqual(deadlineStart, undefined, 'settle did not report its deadline start');
    assert.notEqual(firstBlock, 0, 'no block was read');
    assert.ok(firstBlock >= deadlineStart!, 'the block read started before the deadline was set');
    const elapsed = gaveUp - deadlineStart!;
    assert.ok(elapsed >= 1_000, `settle gave up ${elapsed} ms after its deadline started, before the 1,000 ms deadline`);
    // The read is held until release() below, so settle returned without its answer.
    assert.equal(answered, false, 'the block read was answered before the deadline');
    assert.equal(n.calls.filter((c) => c.method === 'eth_getBlockByNumber').length, 1);
    release();
    // Wait until the held answer has been written to settle's connection.
    await written.promise;
    await new Promise((ok) => setImmediate(ok));
    assert.deepEqual(n.calls.map((c) => c.method).filter((m) => m !== 'eth_chainId' && m !== 'eth_getBlockByNumber'), []);
  } finally {
    release();
    n.server.close();
  }
});

test('wallet preparation reads 1,600 ms slow against a 1,000 ms deadline: no request reaches the node after the deadline, and nothing is sent', async () => {
  const arrivals: { method: string; at: number }[] = [];
  let started = 0;
  const n = await node((method) => {
    arrivals.push({ method, at: monotonicMs() - started });
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_call') return '0x';
    if (PREPARATION.has(method)) return { delayMs: 1_600, result: method === 'eth_estimateGas' ? '0x30000' : method === 'eth_getTransactionCount' ? '0x0' : '0x1' };
    if (method === 'eth_sendRawTransaction') return hashOf('b');
    return undefined;
  });
  try {
    started = monotonicMs();
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 } }),
      (err: unknown) => err instanceof ChainBehindResult && /^the settlement was not ready to send within 1000 ms$/.test(err.message),
    );
    await new Promise((ok) => setTimeout(ok, 6_000));
    // The deadline starts just before the first block read.
    const first = arrivals.find((a) => a.method === 'eth_getBlockByNumber')!.at;
    const late = arrivals.filter((a) => a.at > first + 1_000 + 120).map((a) => `${a.method} at ${a.at - first} ms after the first block read`);
    assert.deepEqual(late, [], 'a request reached the node after the deadline');
    assert.ok(arrivals.some((a) => PREPARATION.has(a.method)), 'no preparation read was made');
    assert.equal(arrivals.filter((a) => a.method === 'eth_sendRawTransaction').length, 0);
  } finally {
    n.server.close();
  }
});

/** A node that answers every settlement call at once, except eth_estimateGas, the last preparation read, which waits `estimateDelayMs`. */
function settlingNode(estimateDelayMs = 0) {
  let firstBlock = 0;
  const started = node((method) => {
    if (method === 'eth_getBlockByNumber' && firstBlock === 0) firstBlock = monotonicMs();
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return estimateDelayMs === 0 ? '0x30000' : { delayMs: estimateDelayMs, result: '0x30000' };
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_sendRawTransaction') return hashOf('b');
    return undefined;
  });
  return started.then((n) => ({ ...n, firstBlock: () => firstBlock }));
}

/** Holds the thread for `ms` without yielding: work no signal or timer can interrupt. */
function hold(ms: number) {
  const until = monotonicMs() + ms;
  while (monotonicMs() < until);
}

/** A signer stand-in that ignores every deadline: it records each entry, holds the thread, then signs. */
function stubbornSigner(holdMs: number) {
  const entries: number[] = [];
  const real = keySigner(generatePrivateKey());
  return {
    entries,
    sign: (digest: Hex) => {
      entries.push(monotonicMs());
      hold(holdMs);
      return real(digest);
    },
  };
}

test('the last preparation read answered 1,600 ms late against a 1,000 ms deadline: a signer that ignores deadlines is never entered, even after the late answer arrives, and nothing is sent', async () => {
  const n = await settlingNode(1_600);
  const signer = stubbornSigner(0);
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 }, signDigest: signer.sign }),
      (err: unknown) => err instanceof ChainBehindResult && err.message === 'the settlement was not ready to send within 1000 ms',
    );
    await new Promise((ok) => setTimeout(ok, 2_500));
    assert.notEqual(n.firstBlock(), 0, 'no block was read');
    assert.ok(n.calls.some((c) => c.method === 'eth_estimateGas'), 'eth_estimateGas was never asked');
    assert.deepEqual(signer.entries.map((at) => `the signer was entered ${at - n.firstBlock()} ms after the first block read`), []);
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  } finally {
    n.server.close();
  }
});

// The deadline is five times the original 1,000 ms so the preparation reads finish before it on a
// loaded host, and the hold exceeds the whole deadline, so the signer returns after it wherever in
// the deadline it was entered: the assertions are unchanged.
test('a signer that ignores deadlines, entered before a 5,000 ms deadline and holding the thread 6,000 ms: it is entered once, its hash is reported, ChainBehindResult, and nothing is sent', async () => {
  const n = await settlingNode();
  const signer = stubbornSigner(6_000);
  const reported: Hex[] = [];
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 }, signDigest: signer.sign, onSigned: (h) => reported.push(h) }),
      (err: unknown) => err instanceof ChainBehindResult && err.message === 'the settlement was not ready to send within 5000 ms',
    );
    assert.equal(signer.entries.length, 1, 'the signer was not entered exactly once');
    assert.ok(signer.entries[0]! - n.firstBlock() < 5_000, `the signer was entered ${signer.entries[0]! - n.firstBlock()} ms after the first block read`);
    assert.equal(reported.length, 1, 'the hash was not reported');
    await new Promise((ok) => setTimeout(ok, 500));
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  } finally {
    n.server.close();
  }
});

test('a hash callback that holds the thread 2,100 ms against a 1,000 ms deadline: the deadline is checked after it returns, ChainBehindResult, and nothing is sent', async () => {
  const n = await settlingNode();
  let returned = 0;
  try {
    await assert.rejects(
      settle({
        rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 },
        onSigned: () => {
          hold(2_100);
          returned = monotonicMs();
        },
      }),
      (err: unknown) => err instanceof ChainBehindResult && err.message === 'the settlement was not ready to send within 1000 ms',
    );
    assert.ok(returned - n.firstBlock() >= 2_000, `the callback returned ${returned - n.firstBlock()} ms after the first block read`);
    await new Promise((ok) => setTimeout(ok, 500));
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  } finally {
    n.server.close();
  }
});

test('a wall clock that steps 800 ms backward while the hash callback holds the thread 1,100 ms against a 1,000 ms deadline: the final check still refuses, and nothing is sent', async (t) => {
  const n = await settlingNode();
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  let callbacks = 0;
  let step: number | undefined;
  try {
    await assert.rejects(
      settle({
        rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 },
        onSigned: () => {
          callbacks++;
          const before = Date.now();
          Date.now = () => realNow() - 800;
          step = before - Date.now();
          hold(1_100);
        },
      }),
      (err: unknown) => err instanceof ChainBehindResult && err.message === 'the settlement was not ready to send within 1000 ms',
    );
    Date.now = realNow;
    assert.equal(callbacks, 1, 'the hash callback did not run once');
    // The wall clock read just after the replacement is 800 ms behind the read just before it, less
    // the few milliseconds between the two reads.
    assert.ok(step !== undefined && step > 750 && step <= 800, `the wall clock stepped back ${step} ms, not 800 ms`);
    await new Promise((ok) => setTimeout(ok, 500));
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  } finally {
    Date.now = realNow;
    n.server.close();
  }
});

test('a node that answers eth_sendRawTransaction with a hash other than the signed transaction\'s: refused by a fixed message, the answer never printed, and no receipt asked for it', { timeout: 20_000 }, async () => {
  const MARKER = `0x${'ab'.repeat(32)}`;
  let sent = '';
  const n = await node((method, params) => {
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return '0x30000';
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_sendRawTransaction') {
      sent = params[0] as string;
      return MARKER;
    }
    return undefined;
  });
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 } }),
      (err: unknown) => err instanceof Error && err.message === 'the node answered the broadcast with a hash other than the signed transaction\'s' && !err.message.includes(MARKER.slice(2, 18)),
    );
    assert.notEqual(sent, '', 'nothing was broadcast');
    assert.deepEqual(n.calls.map((c) => c.method).filter((m) => m === 'eth_getTransactionReceipt' || m === 'eth_getTransactionByHash'), []);
  } finally {
    n.server.close();
  }
});

test('a chain whose latest block is past the mandate\'s expiry, which SettlementVault refuses, against a node that simulates anything: refused after the block read, with nothing simulated, prepared or sent', async () => {
  const n = await node((method) => {
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'), mandateExpiry() + 1n);
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return '0x30000';
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_sendRawTransaction') return hashOf('b');
    return undefined;
  });
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 } }),
      (err: unknown) => err instanceof Error && err.message === "the chain's latest block is past the mandate's expiry",
    );
    assert.ok(n.calls.some((c) => c.method === 'eth_getBlockByNumber'), 'no block was read');
    assert.deepEqual(n.calls.map((c) => c.method).filter((m) => m !== 'eth_chainId' && m !== 'eth_getBlockByNumber'), []);
  } finally {
    n.server.close();
  }
});

/** A node holding one receipt at block 16; the block's hash is `hashes[i]` on its i-th read (the last one repeats). */
function receiptNode(hashes: string[], logs: unknown[] = []) {
  let reads = 0;
  return node((method) => {
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getTransactionReceipt') {
      return {
        transactionHash: hashOf('c'), transactionIndex: '0x0', blockHash: hashes[0], blockNumber: hex(BLOCK), from: `0x${'1'.repeat(40)}`, to: manifest.settlementVault,
        cumulativeGasUsed: '0x1', gasUsed: '0x1', contractAddress: null, logs, logsBloom: `0x${'0'.repeat(512)}`, status: '0x1', effectiveGasPrice: '0x1', type: '0x2',
      };
    }
    if (method === 'eth_getBlockByNumber') return block(hashes[Math.min(reads++, hashes.length - 1)]!);
    if (method === 'eth_call') return `0x${'0'.repeat(63)}1`;
    return undefined;
  });
}

test('the read-back reads both getters at the receipt block, never at latest', async () => {
  const n = await receiptNode([hashOf('a')]);
  try {
    await assert.rejects(readBack({ rpcUrl: n.url, manifest, vaultAbi, bundle, txHash: hashOf('c') as Hex }), /expected one OrderSettled and one Transfer, found 0 and 0/);
    const tags = n.calls.filter((c) => c.method === 'eth_call').map((c) => c.params[1]);
    assert.deepEqual(tags, [hex(BLOCK), hex(BLOCK)]);
  } finally {
    n.server.close();
  }
});

// readBack returns the event's payout recipient and the transfer's from and to only as the one strict
// reader reads them: a log naming the zero address in any of the three is refused with a fixed message.
test('the read-back refuses a zero payout recipient, transfer sender or transfer recipient, or a malformed log address, and returns valid ones', async () => {
  // The shared fixture's token has no letter digit, so no mixed case; this one has.
  const token = strictAddress(`0x${'ab'.repeat(20)}`, 'token');
  const m = { ...manifest, mockUSDC: token };
  const payout = manifest.providers.beta.payoutRecipient;
  const zero = `0x${'0'.repeat(40)}` as Hex;
  const orderId = parseSigned('Mandate', bundle.records.mandate).message.orderId;
  const logsFor = (a: { payout: Hex; from: Hex; to: Hex }) => {
    const base = { blockHash: hashOf('a'), blockNumber: hex(BLOCK), transactionHash: hashOf('c'), transactionIndex: '0x0', removed: false };
    return [
      { ...base, logIndex: '0x0', address: manifest.settlementVault, topics: encodeEventTopics({ abi: vaultAbi, eventName: 'OrderSettled', args: { orderId } } as never),
        data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [hashOf('e') as Hex, a.payout, 4_000_000n]) },
      { ...base, logIndex: '0x1', address: token, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: a.from, to: a.to } }),
        data: encodeAbiParameters([{ type: 'uint256' }], [4_000_000n]) },
    ];
  };
  const good = { payout, from: manifest.settlementVault, to: payout };
  const run = async (logs: unknown[]) => {
    const n = await receiptNode([hashOf('a')], logs);
    try {
      return await readBack({ rpcUrl: n.url, manifest: m, vaultAbi, bundle, txHash: hashOf('c') as Hex });
    } finally {
      n.server.close();
    }
  };
  const r = await run(logsFor(good));
  assert.equal(r.event.payoutRecipient, payout);
  assert.deepEqual([r.transfer.from, r.transfer.to], [manifest.settlementVault, payout]);
  // The address each log was emitted at is read the same way: any single case is the contract, and a
  // mixed case that is not the checksum, or a value that is not an address, is another emitter.
  const flipped = (a: string) => {
    const i = [...a].findIndex((c, k) => k > 1 && /[a-fA-F]/.test(c));
    const c = a[i]!;
    return a.slice(0, i) + (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) + a.slice(i + 1);
  };
  const emittedAt = (index: number, address: string) => logsFor(good).map((l, i) => (i === index ? { ...l, address } : l));
  for (const [index, address, found] of [[0, manifest.settlementVault, '0 and 1'], [1, token, '1 and 0']] as const) {
    for (const same of [address.toLowerCase(), `0x${address.slice(2).toUpperCase()}`]) assert.equal((await run(emittedAt(index, same))).settled, r.settled);
    for (const bad of [flipped(address), '0x1']) {
      await assert.rejects(run(emittedAt(index, bad)), (err: unknown) => err instanceof Error && err.message === `expected one OrderSettled and one Transfer, found ${found}`, `log ${index} at ${bad}`);
    }
  }
  for (const [what, bad] of [['payout recipient', { ...good, payout: zero }], ['transfer sender', { ...good, from: zero }], ['transfer recipient', { ...good, to: zero }]] as const) {
    await assert.rejects(run(logsFor(bad)), (err: unknown) => err instanceof Error && err.message === `the read-back ${what} is not an address`, what);
  }
  // The raw words are read: the right address under a nonzero upper byte, the word's first or its
  // twelfth, is refused, though an ABI decoder that drops those bytes returns the right address.
  const dirtyWord = (word: string, digit: number) => `${word.slice(0, digit)}1${word.slice(digit + 1)}`;
  for (const digit of [0, 23]) {
    const changed = (index: number, change: (l: ReturnType<typeof logsFor>[number]) => object) => logsFor(good).map((l, i) => (i === index ? { ...l, ...change(l) } : l));
    const topic = (k: number) => changed(1, (l) => ({ topics: (l.topics as string[]).map((t, i) => (i === k ? dirtyWord(t, 2 + digit) : t)) }));
    const cases = [
      // payoutRecipient is the second word of OrderSettled's data.
      ['payout recipient', changed(0, (l) => ({ data: dirtyWord(l.data, 2 + 64 + digit) }))],
      ['transfer sender', topic(1)],
      ['transfer recipient', topic(2)],
    ] as const;
    for (const [what, logs] of cases) {
      await assert.rejects(run(logs), (err: unknown) => err instanceof Error && err.message === `the read-back ${what} is not an address`, `${what} with digit ${digit} of its word set`);
    }
  }
});

// Every address in the saved calldata is read from its raw word. The valid call decodes to the
// records that were signed; each address field in turn is zeroed, then given a nonzero upper byte.
test('decodeSettleCalldata refuses a zero address or a nonzero upper byte in any address word, naming the field and never the value, and returns a valid call unchanged', () => {
  const env = envelopeOf(bundle);
  const calldata = encodeFunctionData({ abi: vaultAbi, functionName: 'settleOrder', args: [env] });
  const decoded = decodeSettleCalldata(vaultAbi, calldata);
  assert.equal(decoded.functionName, 'settleOrder');
  const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)));
  const [sent] = decoded.args as [Record<string, { message: Record<string, unknown>; signature: string }>];
  assert.deepEqual(plain(sent), plain(env));
  let fields = 0;
  for (const [record, { message }] of Object.entries(env)) {
    for (const [field, value] of Object.entries(message)) {
      if (typeof value !== 'string' || value.length !== 42) continue;
      fields += 1;
      // A marker in this field alone finds the field's word, whatever other field holds the same address.
      const mark = 'c3'.repeat(20);
      const marked = encodeFunctionData({ abi: vaultAbi, functionName: 'settleOrder', args: [{ ...env, [record]: { ...env[record as keyof typeof env], message: { ...message, [field]: `0x${mark}` } } }] });
      const at = marked.indexOf(mark) - 24;
      const withWord = (word: string) => `${calldata.slice(0, at)}${word}${calldata.slice(at + 64)}` as Hex;
      const digits = value.slice(2).toLowerCase();
      assert.equal(withWord(`${'0'.repeat(24)}${digits}`), calldata, `${record}.${field}: the word was not found`);
      for (const [form, word] of [['zero', '0'.repeat(64)], ['a nonzero first byte', `01${'0'.repeat(22)}${digits}`], ['a nonzero twelfth byte', `${'0'.repeat(23)}1${digits}`]] as const) {
        assert.throws(
          () => decodeSettleCalldata(vaultAbi, withWord(word)),
          (err: unknown) => err instanceof Error && err.message.startsWith("the settlement calldata's ") && err.message.endsWith(`${record}.message.${field} is not an address`) && !err.message.includes(digits),
          `${record}.${field} as ${form}`,
        );
      }
    }
  }
  assert.ok(fields > 0, 'the envelope holds no address');
});

// A String object is written to JSON as plain text, so verifyctl's Stages 1 and 2 pass, and the wire
// reader takes only a primitive string: the wire reader's own refusal comes before the first request.
test("a bundle whose winning quote's quotedAt is a String object: settle refuses with WireError, and no request of any kind is sent", async () => {
  const bad = structuredClone(bundle) as WireAuditBundle;
  const message = bad.records[winningQuoteOf(bundle).name].message as unknown as Record<string, unknown>;
  message.quotedAt = new String(message.quotedAt);
  const n = await settlingNode();
  const signer = stubbornSigner(0);
  try {
    await requireLocalStages(manifest, bad);
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle: bad, chainTime: { timeoutMs: 1_000, pollMs: 50 }, signDigest: signer.sign }),
      (err: unknown) => err instanceof WireError && err.message === 'QuoteEnvelope.quotedAt: not a decimal string',
    );
    assert.deepEqual(n.calls.map((c) => c.method), [], 'a request was sent');
    assert.deepEqual(signer.entries, [], 'the signer was entered');
  } finally {
    n.server.close();
  }
});

// The settlement envelope holds only the winning quote; the verifier's parser, which settle runs
// first, reads both, so the losing quote is refused as well.
test("a bundle whose losing or winning quote's requiredFieldCount is text: settle refuses it in the verifier's parser, and no request of any kind is sent", async () => {
  const winner = winningQuoteOf(bundle).name;
  for (const name of [winner === 'alpha' ? 'beta' : 'alpha', winner] as const) {
    const bad = structuredClone(bundle) as WireAuditBundle;
    const message = bad.records[name].message as unknown as Record<string, unknown>;
    message.requiredFieldCount = String(message.requiredFieldCount);
    const n = await settlingNode();
    const signer = stubbornSigner(0);
    try {
      await assert.rejects(
        settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle: bad, chainTime: { timeoutMs: 1_000, pollMs: 50 }, signDigest: signer.sign }),
        (err: unknown) => err instanceof Error && err.message === `${name}.requiredFieldCount: expected number, not text`,
        name === winner ? 'the winning quote' : 'the losing quote',
      );
      assert.deepEqual(n.calls.map((c) => c.method), [], `a request was sent for ${name}`);
      assert.deepEqual(signer.entries, [], `the signer was entered for ${name}`);
    } finally {
      n.server.close();
    }
  }
});

// Every numeric field of the losing quote, in text its type does not take. The verifier's parser, which
// settle runs first, refuses each one.
test('a losing quote with any numeric field in text its type does not take: settle refuses it, and no request of any kind is sent', async () => {
  const losing = winningQuoteOf(bundle).name === 'alpha' ? 'beta' : 'alpha';
  const n = await settlingNode();
  const signer = stubbornSigner(0);
  try {
    for (const field of ['fee', 'quotedAt', 'quoteExpiry', 'requiredFieldCount']) {
      for (const value of ['two', '0x10', '1.5', ' 5', '05', '', ...(field === 'requiredFieldCount' ? ['2', '9'] : [])]) {
        const bad = structuredClone(bundle) as WireAuditBundle;
        (bad.records[losing].message as unknown as Record<string, unknown>)[field] = value;
        const where = `${losing}.${field} as ${JSON.stringify(value)}`;
        await assert.rejects(
          settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle: bad, chainTime: { timeoutMs: 1_000, pollMs: 50 }, signDigest: signer.sign }),
          (err: unknown) => err instanceof Error && err.message.startsWith(`${losing}.${field}: expected `),
          where,
        );
        assert.deepEqual(n.calls.map((c) => c.method), [], `a request was sent for ${where}`);
      }
    }
    assert.deepEqual(signer.entries, [], 'the signer was entered');
  } finally {
    n.server.close();
  }
});

// Both readers take these three only as decimal strings. settle runs the verifier's parser first, and
// winningQuoteOf reads both quotes with the record reader, so each refuses the losing quote itself.
test("a losing quote with its fee, quotedAt or quoteExpiry as a JSON number: settle refuses it in the verifier's parser and winningQuoteOf in the record reader, and no request of any kind is sent", async () => {
  const losing = winningQuoteOf(bundle).name === 'alpha' ? 'beta' : 'alpha';
  const n = await settlingNode();
  const signer = stubbornSigner(0);
  try {
    for (const field of ['fee', 'quotedAt', 'quoteExpiry']) {
      const bad = structuredClone(bundle) as WireAuditBundle;
      const message = bad.records[losing].message as unknown as Record<string, unknown>;
      message[field] = Number(message[field]);
      assert.throws(
        () => winningQuoteOf(bad),
        (err: unknown) => err instanceof WireError && err.message === `QuoteEnvelope.${field}: not a decimal string`,
        field,
      );
      await assert.rejects(
        settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle: bad, chainTime: { timeoutMs: 1_000, pollMs: 50 }, signDigest: signer.sign }),
        (err: unknown) => err instanceof Error && err.message === `${losing}.${field}: expected decimal string, not a JSON number`,
        field,
      );
      assert.deepEqual(n.calls.map((c) => c.method), [], `a request was sent for ${field}`);
    }
    assert.deepEqual(signer.entries, [], 'the signer was entered');
  } finally {
    n.server.close();
  }
});

test('a receipt block whose hash changes during the read-back is refused as reorganised', async () => {
  const n = await receiptNode([hashOf('a'), hashOf('d')]);
  try {
    await assert.rejects(readBack({ rpcUrl: n.url, manifest, vaultAbi, bundle, txHash: hashOf('c') as Hex }), /no longer the canonical block at its height/);
  } finally {
    n.server.close();
  }
});

test('a poll that wakes at or after the deadline starts no block read: every read starts before the deadline', async () => {
  const starts: number[] = [];
  const pub = { getBlock: async () => { starts.push(monotonicMs()); return { timestamp: 0n }; } };
  const deadline = monotonicMs() + 200;
  await assert.rejects(waitForChainTime(pub, 1n, { timeoutMs: 200, pollMs: 1_000, deadline }), ChainBehindResult);
  assert.ok(starts.length >= 1, 'no block was read');
  assert.deepEqual(starts.filter((t) => t >= deadline).map((t) => `a block read started ${t - deadline} ms after the deadline`), []);
});

test('the signed transaction hash is reported before the broadcast, and a settlement whose receipt shows a revert fails after it was reported', { timeout: 20_000 }, async () => {
  let sent = '';
  const reported: string[] = [];
  const n = await node((method, params) => {
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_blockNumber') return hex(BLOCK);
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return '0x30000';
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_sendRawTransaction') {
      assert.equal(reported.length, 1, 'the hash was not reported before the broadcast');
      sent = params[0] as string;
      return keccak256(sent as Hex);
    }
    if (method === 'eth_getTransactionReceipt') {
      return {
        transactionHash: keccak256(sent as Hex), transactionIndex: '0x0', blockHash: hashOf('a'), blockNumber: hex(BLOCK), from: `0x${'1'.repeat(40)}`, to: manifest.settlementVault,
        cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null, logs: [], logsBloom: `0x${'0'.repeat(512)}`, status: '0x0', type: '0x2',
      };
    }
    return undefined;
  });
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 }, onSigned: (h) => reported.push(h) }),
      (err: unknown) => err instanceof Error && /^settleOrder reverted in 0x[0-9a-f]{64}$/.test(err.message),
    );
    assert.notEqual(sent, '', 'nothing was broadcast');
    assert.deepEqual(reported, [keccak256(sent as Hex)]);
  } finally {
    n.server.close();
  }
});

// settle resolves every vault entry the run uses, the getters readBack calls after the broadcast
// included, before it signs: a vault ABI without anchoredEvidence(bytes32) is refused with nothing
// signed and nothing sent, whoever calls settle.
test('a vault ABI without anchoredEvidence(bytes32): settle refuses with InvalidArtifact before signing, and no eth_sendRawTransaction arrives', async () => {
  const n = await settlingNode();
  const signer = stubbornSigner(0);
  try {
    const abi = vaultAbi.filter((e) => !(e.type === 'function' && e.name === 'anchoredEvidence'));
    assert.ok(abi.length < vaultAbi.length, 'the ABI has no anchoredEvidence');
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi: abi, relayerKey: generatePrivateKey(), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 }, signDigest: signer.sign }),
      (err: unknown) => err instanceof InvalidArtifact && err.message === 'SettlementVault: the artifact ABI differs from the pinned ABI',
    );
    assert.deepEqual(signer.entries, [], 'the signer was entered');
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  } finally {
    n.server.close();
  }
});
