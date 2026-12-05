// The relayer against a stub JSON-RPC node: one deadline bounds the whole path from the first block
// read to the broadcast, wallet preparation reads included, and the read-back reads the getters at the
// receipt's block and rechecks that block's hash.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { keccak256, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runOrder, type WireAuditBundle } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { loadArtifact } from '../src/chain/contracts.ts';
import { pinsOf, type Manifest } from '../src/chain/manifest.ts';
import { ChainBehindResult, readBack, settle, waitForChainTime } from '../src/chain/settle.ts';
import { parseSigned } from '../src/records/wire.ts';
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
    if (method === 'eth_getBlockByNumber' && firstBlock === 0) firstBlock = Date.now();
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
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: privateKeyToAccount(generatePrivateKey()), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 } }),
      (err: unknown) => err instanceof ChainBehindResult && /not ready to send within 1000 ms/.test(err.message),
    );
    const elapsed = Date.now() - firstBlock;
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
  const n = await node(() => undefined);
  n.server.removeAllListeners('request');
  n.server.on('request', async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params: unknown[] };
    n.calls.push({ method: r.method, params: r.params });
    let result: unknown;
    if (r.method === 'eth_chainId') result = hex(manifest.chainId);
    else if (r.method === 'eth_getBlockByNumber') {
      if (firstBlock === 0) firstBlock = Date.now();
      await held;
      answered = true;
      result = { ...block(hashOf('a')), timestamp: '0x0' };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'unsupported' } } : { jsonrpc: '2.0', id: r.id, result }));
  });
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: privateKeyToAccount(generatePrivateKey()), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 } }),
      (err: unknown) => err instanceof ChainBehindResult && /^no block at or after the result's completedAt was seen within 1000 ms$/.test(err.message),
    );
    const elapsed = Date.now() - firstBlock;
    assert.notEqual(firstBlock, 0, 'no block was read');
    assert.ok(elapsed >= 900, `the wait gave up ${elapsed} ms after the first block read, before the 1,000 ms deadline`);
    assert.ok(elapsed < 2_000, 'the wait ran past the deadline');
    assert.equal(answered, false, 'the block read was answered before the deadline');
    assert.equal(n.calls.filter((c) => c.method === 'eth_getBlockByNumber').length, 1);
    release();
    await new Promise((ok) => setTimeout(ok, 1_200));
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
    arrivals.push({ method, at: Date.now() - started });
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_call') return '0x';
    if (PREPARATION.has(method)) return { delayMs: 1_600, result: method === 'eth_estimateGas' ? '0x30000' : method === 'eth_getTransactionCount' ? '0x0' : '0x1' };
    if (method === 'eth_sendRawTransaction') return hashOf('b');
    return undefined;
  });
  try {
    started = Date.now();
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: privateKeyToAccount(generatePrivateKey()), bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 } }),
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

test('local signing 4,000 ms slow against a 1,000 ms deadline: the signer is entered and given the deadline signal, ChainBehindResult at the deadline, the signal is fired by the time the signer would use the key, and nothing is sent', async () => {
  let firstBlock = 0;
  const n = await node((method) => {
    if (method === 'eth_getBlockByNumber' && firstBlock === 0) firstBlock = Date.now();
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getBlockByNumber') return block(hashOf('a'));
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return '0x30000';
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_sendRawTransaction') return hashOf('b');
    return undefined;
  });
  const signer = privateKeyToAccount(generatePrivateKey());
  let entered = false;
  let keyUsed = false;
  let firedAtKey: boolean | undefined;
  const slow = {
    ...signer,
    signTransaction: async (tx: Parameters<typeof signer.signTransaction>[0], options?: { signal?: AbortSignal }) => {
      entered = true;
      await new Promise((ok) => setTimeout(ok, 4_000));
      firedAtKey = options?.signal?.aborted;
      if (firedAtKey === true) throw new Error('signing stopped by the deadline signal');
      keyUsed = true;
      return signer.signTransaction(tx);
    },
  } as unknown as typeof signer;
  try {
    await assert.rejects(
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: slow, bundle, chainTime: { timeoutMs: 1_000, pollMs: 50 } }),
      (err: unknown) => err instanceof ChainBehindResult && /^the settlement was not ready to send within 1000 ms$/.test(err.message),
    );
    const elapsed = Date.now() - firstBlock;
    assert.notEqual(firstBlock, 0, 'no block was read');
    assert.ok(entered, 'the signer was never entered');
    assert.ok(elapsed >= 900, `the relayer gave up ${elapsed} ms after the first block read, before the 1,000 ms deadline`);
    assert.ok(elapsed < 2_000, `the relayer waited ${elapsed} ms after the first block read for signing, past the 1,000 ms deadline`);
    await new Promise((ok) => setTimeout(ok, 5_000));
    assert.equal(firedAtKey, true, 'the signer reached the key without a fired deadline signal');
    assert.equal(keyUsed, false, 'the key was used after the deadline');
    assert.equal(n.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  } finally {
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
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: privateKeyToAccount(generatePrivateKey()), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 } }),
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
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: privateKeyToAccount(generatePrivateKey()), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 } }),
      (err: unknown) => err instanceof Error && err.message === "the chain's latest block is past the mandate's expiry",
    );
    assert.ok(n.calls.some((c) => c.method === 'eth_getBlockByNumber'), 'no block was read');
    assert.deepEqual(n.calls.map((c) => c.method).filter((m) => m !== 'eth_chainId' && m !== 'eth_getBlockByNumber'), []);
  } finally {
    n.server.close();
  }
});

/** A node holding one receipt at block 16; the block's hash is `hashes[i]` on its i-th read (the last one repeats). */
function receiptNode(hashes: string[]) {
  let reads = 0;
  return node((method) => {
    if (method === 'eth_chainId') return hex(manifest.chainId);
    if (method === 'eth_getTransactionReceipt') {
      return {
        transactionHash: hashOf('c'), transactionIndex: '0x0', blockHash: hashes[0], blockNumber: hex(BLOCK), from: `0x${'1'.repeat(40)}`, to: manifest.settlementVault,
        cumulativeGasUsed: '0x1', gasUsed: '0x1', contractAddress: null, logs: [], logsBloom: `0x${'0'.repeat(512)}`, status: '0x1', effectiveGasPrice: '0x1', type: '0x2',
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
  const pub = { getBlock: async () => { starts.push(Date.now()); return { timestamp: 0n }; } };
  const deadline = Date.now() + 200;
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
      settle({ rpcUrl: n.url, manifest, vaultAbi, account: privateKeyToAccount(generatePrivateKey()), bundle, chainTime: { timeoutMs: 5_000, pollMs: 50 }, onSigned: (h) => reported.push(h) }),
      (err: unknown) => err instanceof Error && /^settleOrder reverted in 0x[0-9a-f]{64}$/.test(err.message),
    );
    assert.notEqual(sent, '', 'nothing was broadcast');
    assert.deepEqual(reported, [keccak256(sent as Hex)]);
  } finally {
    n.server.close();
  }
});
