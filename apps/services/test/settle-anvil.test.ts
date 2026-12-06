// Integration test on a local Anvil chain: deploy MockUSDC and SettlementVault for the world's keys,
// run Order #1 and Order #4 through the buyer, settle each with the relayer, read the settlement back,
// replay, and scan the calldata. Needs `anvil` on PATH and the contracts built under contracts/out.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { invoiceFields } from '@euthyna/shared';
import { BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, erc20Abi, getAddress, http, stringToHex, type Hex } from 'viem';
import { runOrder, type WireAuditBundle } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { deployLocal, InvalidArtifact, loadArtifact, localDevAccount, localDevKey } from '../src/chain/contracts.ts';
import { fieldNameNeedles, findLeaks, invoiceValueNeedles, saltNeedles, VERDICT_NEEDLES } from '../src/chain/leak.ts';
import { domainOf, InvalidManifest, parseManifest, pinsOf, type Manifest } from '../src/chain/manifest.ts';
import { bundleDomain, ChainBehindResult, decodeSettleCalldata, evidenceOf, expectationOf, InvalidSettleInput, LocalChecksFailed, readBack, requireLocalStages, settle, settlementChecks } from '../src/chain/settle.ts';
import { chainStage3, localStages } from '../src/chain/verifier.ts';
import { postSettleChecks, preSettleChecks } from '../src/chain/run-checks.ts';
import { parseSigned } from '../src/records/wire.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { parseInvoice, readOrder } from '../src/vault/orders.ts';
import { ADDRESS_FORMS, ADDRESS_MARKER, MANIFEST_SLOTS } from './address-forms.ts';
import { ALLOWED, scenarioInvoice, startWorld } from './world.ts';

const OUT = resolve(import.meta.dirname, '../../../contracts/out');
const vaultAbi = loadArtifact(OUT, 'SettlementVault').abi;

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let anvil: ChildProcess;
let rpcUrl: string;
let manifest: Manifest;

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });
}

before(async () => {
  const port = await freePort();
  rpcUrl = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const pub = createPublicClient({ transport: http(rpcUrl) });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch (err) {
      if (i > 50) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  w = await startWorld({
    deployVault: async (pinned) => {
      manifest = { ...(await deployLocal(rpcUrl, OUT, pinned)), providers: pinsOf(pinned) };
      return manifest.settlementVault;
    },
  });
});
after(() => {
  w?.close();
  anvil?.kill();
});

const policy = (fee: string, requiredFields: readonly string[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });
const buyerStore = openStore(':memory:');
migrateBuyerStore(buyerStore);

async function buy(): Promise<{ orderId: Hex; bundle: WireAuditBundle }> {
  const { orderId } = w.newOrder(scenarioInvoice);
  const out = await runOrder(
    { domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store: buyerStore },
    orderId as Hex,
  );
  assert.equal(out.outcome, 'SETTLEABLE');
  if (out.outcome !== 'SETTLEABLE') throw new Error('unreachable');
  return { orderId: orderId as Hex, bundle: out.bundle };
}

/** The services run on a manual clock; a block is mined just after it, so the chain's latest block has caught up with it. */
async function alignBlockTime(): Promise<void> {
  const testClient = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const latest = (await pub.getBlock()).timestamp;
  const next = w.clock.nowSeconds() + 1n > latest ? w.clock.nowSeconds() + 1n : latest + 1n;
  await testClient.setNextBlockTimestamp({ timestamp: next });
  await testClient.mine({ blocks: 1 });
}

async function balanceOf(address: Hex): Promise<bigint> {
  const pub = createPublicClient({ transport: http(rpcUrl) });
  return pub.readContract({ address: manifest.mockUSDC, abi: erc20Abi, functionName: 'balanceOf', args: [address] });
}

/**
 * A recording RPC endpoint: it records every request it receives and answers each with HTTP 500. A
 * preflight test passes its URL as the RPC URL, closes it, and then asserts its record is empty.
 */
async function recordingEndpoint(): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = createHttpServer((req, res) => {
    requests.push(String(req.method));
    req.resume();
    res.writeHead(500).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    requests,
    close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}

async function settleAndCheck(bundle: WireAuditBundle, payout: Hex, fee: bigint) {
  const before = await balanceOf(payout);
  await alignBlockTime();
  const s = await settle({ rpcUrl, manifest, vaultAbi, relayerKey: localDevKey(31337), bundle });
  const r = await readBack({ rpcUrl, manifest, vaultAbi, bundle, txHash: s.txHash });
  assert.equal(r.settled, true);
  assert.equal(r.anchoredEvidence, r.recomputedEvidence);
  assert.equal(r.event.evidenceBundleHash, r.recomputedEvidence);
  assert.equal(r.event.payoutRecipient, payout);
  assert.equal(r.event.agreedFee, fee);
  assert.deepEqual(r.transfer, { token: manifest.mockUSDC, from: manifest.settlementVault, to: payout, value: fee });
  assert.equal((await balanceOf(payout)) - before, fee);
  const e = expectationOf(manifest, bundle);
  assert.deepEqual(e, { orderId: s.orderId, payout, fee });
  for (const [name, ok] of Object.entries(settlementChecks(manifest, r, e))) assert.equal(ok, true, name);
  return s;
}

function assertCalldataClean(orderId: Hex, bundle: WireAuditBundle, calldata: Hex) {
  const decoded = JSON.stringify(decodeSettleCalldata(vaultAbi, calldata));
  const order = readOrder(w.vaultDb, orderId);
  assert.ok(order);
  const o = bundle.openings;
  const needles = [
    ...fieldNameNeedles(invoiceFields),
    ...invoiceValueNeedles(parseInvoice(scenarioInvoice)),
    ...VERDICT_NEEDLES,
    ...saltNeedles(order.salts),
    ...saltNeedles({ mandatePolicySalt: o.mandate.mandatePolicySalt, alphaQuoteFieldsSalt: o.alpha.quoteFieldsSalt, betaQuoteFieldsSalt: o.beta.quoteFieldsSalt, resultOutcomeSalt: o.result.resultOutcomeSalt }),
  ];
  for (const n of needles) {
    assert.equal(findLeaks(`${calldata}${stringToHex(n.text).slice(2)}`, [n]).length, 1, `the scanner does not find ${n.label} planted in the calldata`);
  }
  assert.deepEqual(findLeaks(calldata, needles), [], 'raw calldata');
  assert.deepEqual(findLeaks(decoded, needles), [], 'decoded calldata');
  assert.ok(!/verdict/i.test(decoded), 'decoded calldata names a verdict');
}

test('Order #1 settles on Anvil: beta paid 4000000, anchored evidence equals the recomputed hash, replay reverts', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const s = await settleAndCheck(bundle, w.pinned.providers.beta.payout, 4_000_000n);
  assertCalldataClean(orderId, bundle, s.calldata);

  await alignBlockTime();
  await assert.rejects(
    settle({ rpcUrl, manifest, vaultAbi, relayerKey: localDevKey(31337), bundle }),
    (err: unknown) => {
      const revert = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      assert.ok(revert instanceof ContractFunctionRevertedError, String(err));
      assert.equal(revert.data?.errorName, 'OrderAlreadySettled');
      return true;
    },
  );
});

test('Order #4 settles on Anvil: alpha paid 3000000', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const s = await settleAndCheck(bundle, w.pinned.providers.alpha.payout, 3_000_000n);
  assertCalldataClean(orderId, bundle, s.calldata);
});

// The delta audit's case: an OrderSettled whose orderId is not indexed keeps the event's signature and
// topic, so a check by signature alone accepted it, the settlement was sent, and only the read-back of
// the real receipt failed (DecodeLogDataMismatch). Every entry is now compared with its pinned form:
// settle refuses that ABI before it reads the chain, with the relayer nonce unchanged, and readBack
// refuses it on the same successful receipt before it decodes anything.
test('an OrderSettled ABI whose orderId is not indexed: settle refuses with InvalidArtifact before any request and the relayer nonce is unchanged; readBack refuses it on the real receipt', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { bundle } = await buy();
  const unindexed = (JSON.parse(JSON.stringify(vaultAbi)) as { type: string; name?: string; inputs?: { name: string; indexed?: boolean }[] }[]).map((e) =>
    e.type === 'event' && e.name === 'OrderSettled' ? { ...e, inputs: e.inputs!.map((i) => (i.name === 'orderId' ? { ...i, indexed: false } : i)) } : e,
  ) as unknown as typeof vaultAbi;
  const refused = (err: unknown) => err instanceof InvalidArtifact && err.message === 'SettlementVault: the artifact ABI differs from the pinned ABI';
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const relayer = localDevAccount(31337).address;
  await alignBlockTime();
  const before = await pub.getTransactionCount({ address: relayer, blockTag: 'pending' });
  // The RPC URL is a recording endpoint, closed before its record is read: no request of any kind.
  const rec = await recordingEndpoint();
  try {
    await assert.rejects(settle({ rpcUrl: rec.url, manifest, vaultAbi: unindexed, relayerKey: localDevKey(31337), bundle }), refused);
  } finally {
    await rec.close();
  }
  assert.deepEqual(rec.requests, [], 'a request reached the RPC endpoint');
  assert.equal(await pub.getTransactionCount({ address: relayer, blockTag: 'pending' }), before, 'a transaction was sent');
  const s = await settleAndCheck(bundle, w.pinned.providers.beta.payout, 4_000_000n);
  // readBack is given the real settlement's hash, and a recording endpoint as its RPC URL: it refuses
  // the ABI before any request.
  const back = await recordingEndpoint();
  try {
    await assert.rejects(readBack({ rpcUrl: back.url, manifest, vaultAbi: unindexed, bundle, txHash: s.txHash }), refused);
  } finally {
    await back.close();
  }
  assert.deepEqual(back.requests, [], 'readBack sent a request to the RPC endpoint');
});

// The delta audit's case: an artifact holding a custom error that shares the settledOrders(bytes32)
// getter's name and argument type. When artifact errors were appended to the lookup ABI, settle
// accepted it and the getter call after the broadcast failed (AbiFunctionNotFoundError) on a
// successful receipt. The artifact must now equal the pinned ABI, so settle refuses it before any
// request, and readBack refuses it on the same successful receipt before any lookup.
test("an artifact with an error named like the settledOrders(bytes32) getter: settle refuses with InvalidArtifact before any request and the relayer nonce is unchanged; readBack refuses it on a successful receipt", async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { bundle } = await buy();
  const shadowed = [...(JSON.parse(JSON.stringify(vaultAbi)) as unknown[]), { type: 'error', name: 'settledOrders', inputs: [{ name: 'orderId', type: 'bytes32' }] }] as unknown as typeof vaultAbi;
  const refused = (err: unknown) => err instanceof InvalidArtifact && err.message === 'SettlementVault: the artifact ABI differs from the pinned ABI';
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const relayer = localDevAccount(31337).address;
  await alignBlockTime();
  const before = await pub.getTransactionCount({ address: relayer, blockTag: 'pending' });
  // The RPC URL is a recording endpoint, closed before its record is read: no request of any kind.
  const rec = await recordingEndpoint();
  try {
    await assert.rejects(settle({ rpcUrl: rec.url, manifest, vaultAbi: shadowed, relayerKey: localDevKey(31337), bundle }), refused);
  } finally {
    await rec.close();
  }
  assert.deepEqual(rec.requests, [], 'a request reached the RPC endpoint');
  assert.equal(await pub.getTransactionCount({ address: relayer, blockTag: 'pending' }), before, 'a transaction was sent');
  const s = await settleAndCheck(bundle, w.pinned.providers.beta.payout, 4_000_000n);
  // readBack is given the real settlement's hash, and a recording endpoint as its RPC URL: it refuses
  // the ABI before any request.
  const back = await recordingEndpoint();
  try {
    await assert.rejects(readBack({ rpcUrl: back.url, manifest, vaultAbi: shadowed, bundle, txHash: s.txHash }), refused);
  } finally {
    await back.close();
  }
  assert.deepEqual(back.requests, [], 'readBack sent a request to the RPC endpoint');
});

// settle checks its other inputs before the first request: a malformed RPC URL, relayer key or
// manifest is refused with a fixed message that quotes nothing it was given, and nothing is sent.
test('settle with a malformed RPC URL, relayer key or manifest: InvalidSettleInput with a fixed message, and the relayer nonce is unchanged', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { bundle } = await buy();
  const marker = 'SETTLE-INPUT-MARKER-91d2';
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const relayer = localDevAccount(31337).address;
  const before = await pub.getTransactionCount({ address: relayer, blockTag: 'pending' });
  const key = localDevKey(31337);
  // Every case whose URL is valid is given a recording endpoint, closed before its record is read.
  const rec = await recordingEndpoint();
  const cases: [string, Parameters<typeof settle>[0], string][] = [
    ['an RPC URL that does not parse', { rpcUrl: marker, manifest, vaultAbi, relayerKey: key, bundle }, 'settle: the RPC URL is not an http or https URL'],
    ['an RPC URL that is not http or https', { rpcUrl: `ftp://${marker}`, manifest, vaultAbi, relayerKey: key, bundle }, 'settle: the RPC URL is not an http or https URL'],
    ['a relayer key that is a marker', { rpcUrl: rec.url, manifest, vaultAbi, relayerKey: marker as Hex, bundle }, 'settle: the relayer key is not a valid 32-byte secp256k1 key'],
    ['a relayer key of 31 bytes', { rpcUrl: rec.url, manifest, vaultAbi, relayerKey: key.slice(0, 64) as Hex, bundle }, 'settle: the relayer key is not a valid 32-byte secp256k1 key'],
    ['a relayer key of zero', { rpcUrl: rec.url, manifest, vaultAbi, relayerKey: `0x${'0'.repeat(64)}`, bundle }, 'settle: the relayer key is not a valid 32-byte secp256k1 key'],
    ['a manifest whose bank authority is a marker', { rpcUrl: rec.url, manifest: { ...manifest, bankAuthority: marker as Hex }, vaultAbi, relayerKey: key, bundle }, 'settle: the manifest is not a valid manifest'],
    ['a chain timeout of zero', { rpcUrl: rec.url, manifest, vaultAbi, relayerKey: key, bundle, chainTime: { timeoutMs: 0 } }, 'settle: the chain-time options are not positive integers'],
  ];
  try {
    for (const [what, args, message] of cases) {
      await assert.rejects(settle(args), (err: unknown) => err instanceof InvalidSettleInput && err.message === message && !err.message.includes(marker), what);
    }
  } finally {
    await rec.close();
  }
  assert.deepEqual(rec.requests, [], 'a request reached the RPC endpoint');
  assert.equal(await pub.getTransactionCount({ address: relayer, blockTag: 'pending' }), before, 'a transaction was sent');
});

// Every manifest address slot, in every malformed form, is refused by the one strict reader before
// settle makes any request: the RPC URL is a recording endpoint, closed before its record is read,
// and the relayer's pending nonce on the chain is unchanged.
test('settle with any manifest address slot malformed (0x1, short, long, bad checksum, marker, zero): InvalidSettleInput, no RPC request, and the relayer nonce is unchanged', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { bundle } = await buy();
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const relayer = localDevAccount(31337).address;
  const before = await pub.getTransactionCount({ address: relayer, blockTag: 'pending' });
  const methods: string[] = [];
  const server = createHttpServer((req, res) => {
    methods.push(String(req.method));
    req.resume();
    res.writeHead(500).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const recorder = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let cases = 0;
  try {
    for (const [slot, edit] of MANIFEST_SLOTS) {
      for (const [form, value] of ADDRESS_FORMS) {
        const m = structuredClone(manifest) as Record<string, any>;
        edit(m, value);
        await assert.rejects(
          settle({ rpcUrl: recorder, manifest: m as Manifest, vaultAbi, relayerKey: localDevKey(31337), bundle }),
          (err: unknown) => err instanceof InvalidSettleInput && err.message === 'settle: the manifest is not a valid manifest' && !err.message.includes(ADDRESS_MARKER),
          `${slot} as ${form}`,
        );
        cases += 1;
      }
    }
  } finally {
    await new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); });
  }
  assert.equal(cases, 54);
  assert.deepEqual(methods, [], 'a request reached the RPC endpoint');
  assert.equal(await pub.getTransactionCount({ address: relayer, blockTag: 'pending' }), before, 'a transaction was sent');
});

// The callbacks are type-checked with the other inputs, before the first request: the RPC URL is a
// recording endpoint, and it records no request.
test('settle with onSigned, onDeadlineStart or signDigest that is not a function: InvalidSettleInput naming it, no RPC request, and the relayer nonce is unchanged', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { bundle } = await buy();
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const relayer = localDevAccount(31337).address;
  const before = await pub.getTransactionCount({ address: relayer, blockTag: 'pending' });
  // The RPC URL is a recording endpoint, closed before its record is read: no request of any kind.
  const rec = await recordingEndpoint();
  let cases = 0;
  try {
    for (const name of ['onSigned', 'onDeadlineStart', 'signDigest'] as const) {
      for (const value of ['not a function', 1, {}]) {
        await assert.rejects(
          settle({ rpcUrl: rec.url, manifest, vaultAbi, relayerKey: localDevKey(31337), bundle, [name]: value } as never),
          (err: unknown) => err instanceof InvalidSettleInput && err.message === `settle: ${name} is not a function`,
          `${name} as ${typeof value}`,
        );
        cases += 1;
      }
    }
  } finally {
    await rec.close();
  }
  assert.equal(cases, 9);
  assert.deepEqual(rec.requests, [], 'a request reached the RPC endpoint');
  assert.equal(await pub.getTransactionCount({ address: relayer, blockTag: 'pending' }), before, 'a transaction was sent');
});

/** The manifest with every address slot written all upper case: a form parseManifest accepts. */
function upperCaseManifest(m: Manifest): Manifest {
  const U = (a: string) => `0x${a.slice(2).toUpperCase()}` as Hex;
  const p = (x: Manifest['providers']['alpha']) => ({ signer: U(x.signer), payoutRecipient: U(x.payoutRecipient) });
  return {
    ...m,
    settlementVault: U(m.settlementVault),
    mockUSDC: U(m.mockUSDC),
    bankAuthority: U(m.bankAuthority),
    releaseAuthority: U(m.releaseAuthority),
    buyerAgent: U(m.buyerAgent),
    providers: { alpha: p(m.providers.alpha), beta: p(m.providers.beta) },
  };
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));

// The audit's Major 1, the class: every exported function that takes a manifest parses it with
// parseManifest first and uses only the parsed result. Each refuses exactly what parseManifest
// refuses, in every address slot and every malformed form, with InvalidManifest and before any RPC
// request (the RPC URL is a recording endpoint); and each accepts what parseManifest accepts (every
// address written all upper case), with the same result as for the checksummed manifest.
test('every exported function that takes a manifest refuses what parseManifest refuses before any RPC request, and accepts the all-uppercase manifest with the same result', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const s = await settleAndCheck(bundle, w.pinned.providers.alpha.payout, 3_000_000n);
  const facts = await readBack({ rpcUrl, manifest, vaultAbi, bundle, txHash: s.txHash });
  const e = expectationOf(manifest, bundle);
  const text = JSON.stringify(bundle);
  const invoice = parseInvoice(scenarioInvoice);
  const entries: readonly (readonly [string, (m: Manifest, url: string) => Promise<unknown>])[] = [
    ['requireLocalStages', (m) => requireLocalStages(m, bundle)],
    ['localStages', (m) => localStages(m, text)],
    ['chainStage3', (m, url) => chainStage3(m, text, url, s.txHash)],
    ['readBack', (m, url) => readBack({ rpcUrl: url, manifest: m, vaultAbi, bundle, txHash: s.txHash })],
    ['expectationOf', async (m) => expectationOf(m, bundle)],
    ['settlementChecks', async (m) => settlementChecks(m, facts, e)],
    ['domainOf', async (m) => domainOf(m)],
    ['preSettleChecks', (m) => preSettleChecks({ manifest: m, bundle, createdOrderId: orderId, expect: { winner: 'alpha', fee: 3_000_000n }, invoice, vaultAbi, calldataNeedles: [] })],
    ['postSettleChecks', (m, url) => postSettleChecks({ rpcUrl: url, manifest: m, bundle, settlement: s, facts, expectation: e, calldata: s.calldata, createdOrderId: orderId })],
  ];
  const rec = await recordingEndpoint();
  let refused = 0;
  try {
    for (const [slot, edit] of MANIFEST_SLOTS) {
      for (const [form, value] of ADDRESS_FORMS) {
        const m = structuredClone(manifest) as Record<string, any>;
        edit(m, value);
        assert.throws(() => parseManifest(m), `parseManifest accepts ${slot} as ${form}`);
        for (const [name, call] of entries) {
          await assert.rejects(
            call(m as Manifest, rec.url),
            (err: unknown) => err instanceof InvalidManifest && err.message === `${name}: the manifest is not a valid manifest` && !err.message.includes(ADDRESS_MARKER),
            `${name} with ${slot} as ${form}`,
          );
          refused += 1;
        }
      }
    }
  } finally {
    await rec.close();
  }
  assert.equal(refused, 9 * 9 * 6);
  assert.deepEqual(rec.requests, [], 'a request reached the RPC endpoint');

  const upper = upperCaseManifest(manifest);
  assert.notEqual(upper.settlementVault, manifest.settlementVault, 'starting state: the vault is written in another form');
  assert.equal(upper.settlementVault, `0x${manifest.settlementVault.slice(2).toUpperCase()}`);
  assert.deepEqual(parseManifest(upper), parseManifest(manifest));
  for (const [name, call] of entries) {
    assert.equal(json(await call(upper, rpcUrl)), json(await call(manifest, rpcUrl)), name);
  }
  const pre = await preSettleChecks({ manifest: upper, bundle, createdOrderId: orderId, expect: { winner: 'alpha', fee: 3_000_000n }, invoice, vaultAbi, calldataNeedles: [] });
  assert.ok(Object.values(pre.checks).every(Boolean), json(pre.checks));
  const post = await postSettleChecks({ rpcUrl, manifest: upper, bundle, settlement: s, facts, expectation: e, calldata: s.calldata, createdOrderId: orderId });
  assert.ok(Object.values(post).every(Boolean), json(post));
  assert.equal((await chainStage3(upper, text, rpcUrl, s.txHash)).status, 'PASS');
});

/** A checksummed address with the case of its first letter flipped: a mixed case that is not its checksum. */
function badChecksum(value: string): string {
  const c = getAddress(value);
  const i = [...c].findIndex((ch, j) => j > 1 && /[a-fA-F]/.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}

// The audit's Major 2 at the relayer: a bundle whose domain.verifyingContract has a bad mixed-case
// checksum passed verifyctl's Stages 1 and 2 and was broadcast, and a zero contract was accepted.
// bundleDomain and settle now read it with the one strict reader: each malformed form is refused, by
// settle before any RPC request, and the all-uppercase form reads as the checksummed one.
test('a bundle whose verifying contract has a bad checksum, is zero or is malformed: bundleDomain and settle refuse it before any RPC request; the all-uppercase form is read as the checksummed one', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { bundle } = await buy();
  const valid = bundle.domain.verifyingContract;
  const forms: readonly (readonly [string, string])[] = [['a bad checksum', badChecksum(valid)], ...ADDRESS_FORMS.filter(([f]) => f !== 'a bad checksum')];
  const rec = await recordingEndpoint();
  let refused = 0;
  try {
    for (const [form, value] of forms) {
      const b = structuredClone(bundle);
      b.domain.verifyingContract = value as Hex;
      assert.throws(() => bundleDomain(b), (err: unknown) => err instanceof Error && err.message === 'bundle.domain.verifyingContract: expected address', `bundleDomain with ${form}`);
      await assert.rejects(settle({ rpcUrl: rec.url, manifest, vaultAbi, relayerKey: localDevKey(31337), bundle: b }), `settle with ${form}`);
      await assert.rejects(requireLocalStages(manifest, b), `Stages 1 and 2 with ${form}`);
      refused += 1;
    }
  } finally {
    await rec.close();
  }
  assert.equal(refused, 6);
  assert.deepEqual(rec.requests, [], 'a request reached the RPC endpoint');
  const upper = structuredClone(bundle);
  upper.domain.verifyingContract = `0x${valid.slice(2).toUpperCase()}` as Hex;
  assert.deepEqual(bundleDomain(upper), bundleDomain(bundle));
  await requireLocalStages(manifest, upper);
});

// The audit's Minor 3: preSettleChecks passes the vault ABI through vaultInterface before Stages 1
// and 2 and their early return, so an ABI with a null entry or without settleOrder is refused as
// InvalidArtifact even when the stages fail and nothing would be encoded.
test('preSettleChecks refuses a vault ABI with a null entry or without settleOrder as InvalidArtifact, before the Stage 1 and 2 early return', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const invoice = parseInvoice(scenarioInvoice);
  const otherBank = { ...manifest, bankAuthority: localDevAccount(31337).address };
  const failingStages = await preSettleChecks({ manifest: otherBank, bundle, createdOrderId: orderId, expect: { winner: 'alpha', fee: 3_000_000n }, invoice, vaultAbi, calldataNeedles: [] });
  assert.equal(failingStages.checks.stage1 && failingStages.checks.stage2, false, 'starting state: Stages 1 and 2 do not both pass for another bank authority');
  const abis: [string, unknown][] = [
    ['a null entry', [...(JSON.parse(JSON.stringify(vaultAbi)) as unknown[]), null]],
    ['no settleOrder', (JSON.parse(JSON.stringify(vaultAbi)) as { name?: string }[]).filter((x) => x.name !== 'settleOrder')],
  ];
  for (const [what, abi] of abis) {
    for (const [stages, m] of [['passing', manifest], ['failing', otherBank]] as const) {
      await assert.rejects(
        preSettleChecks({ manifest: m, bundle, createdOrderId: orderId, expect: { winner: 'alpha', fee: 3_000_000n }, invoice, vaultAbi: abi as typeof vaultAbi, calldataNeedles: [] }),
        (err: unknown) => err instanceof InvalidArtifact && err.message === 'SettlementVault: the artifact ABI differs from the pinned ABI',
        `${what} with Stages 1 and 2 ${stages}`,
      );
    }
  }
});

test('the post-settle checks run verifyctl Stage 3 on the settlement: all pass for the manifest deployed, and only stage3 fails for a manifest naming other token decimals, which no other host check reads', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const s = await settleAndCheck(bundle, w.pinned.providers.alpha.payout, 3_000_000n);
  const failing = async (m: Manifest) => {
    const facts = await readBack({ rpcUrl, manifest: m, vaultAbi, bundle, txHash: s.txHash });
    const checks = await postSettleChecks({ rpcUrl, manifest: m, bundle, settlement: s, facts, expectation: expectationOf(m, bundle), calldata: s.calldata, createdOrderId: orderId });
    assert.ok('stage3' in checks, 'no stage3 check');
    return Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  };
  assert.deepEqual(await failing(manifest), []);
  assert.deepEqual(await failing({ ...manifest, paymentTokenDecimals: manifest.paymentTokenDecimals + 1 }), ['stage3']);
});

test('the evidence hash is recomputed from the bundle: a changed result record gives a different hash', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  const { bundle } = await buy();
  const changed = structuredClone(bundle);
  changed.records.result.message.completedAt = String(BigInt(String(bundle.records.result.message.completedAt)) + 1n);
  assert.notEqual(evidenceOf(changed), evidenceOf(bundle));
});

/** An order whose result is signed a minute after the chain's latest block, as on a chain whose blocks lag the signing clock. */
async function orderAheadOfChain() {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const pub = createPublicClient({ transport: http(rpcUrl) });
  w.clock.advance((await pub.getBlock()).timestamp - w.clock.nowSeconds() + 60n);
  // Each read of the clock moves it one second, so the result is signed after the acceptance.
  const read = w.clock.nowSeconds;
  w.clock.nowSeconds = () => {
    w.clock.advance(1n);
    return read();
  };
  const { orderId, bundle } = await buy().finally(() => (w.clock.nowSeconds = read));
  const completedAt = parseSigned('VerificationResult', bundle.records.result).message.completedAt;
  const acceptedAt = parseSigned('OrderAcceptance', bundle.records.acceptance).message.acceptedAt;
  assert.ok(acceptedAt < completedAt, 'starting state: the result is signed after the acceptance');
  assert.ok((await pub.getBlock()).timestamp < acceptedAt, 'starting state: the latest block is earlier than the acceptance');
  const relayer = localDevAccount(31337).address;
  return { orderId, bundle, completedAt, pub, nonce: () => pub.getTransactionCount({ address: relayer }) };
}

test('the relayer waits until the latest block reaches the result\'s completedAt, then settles once', async () => {
  const { orderId, bundle, completedAt, pub, nonce } = await orderAheadOfChain();
  const nonceBefore = await nonce();
  let done = false;
  const pending = settle({ rpcUrl, manifest, vaultAbi, relayerKey: localDevKey(31337), bundle, chainTime: { timeoutMs: 20_000, pollMs: 100 } }).finally(() => (done = true));
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(done, false, 'settle returned before the chain reached completedAt');
  assert.equal(await nonce(), nonceBefore, 'a transaction was sent before the chain reached completedAt');
  const testClient = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
  // One second short of the result, past the acceptance: still nothing is sent.
  await testClient.setNextBlockTimestamp({ timestamp: completedAt - 1n });
  await testClient.mine({ blocks: 1 });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(done, false, 'settle returned while the latest block was one second short of completedAt');
  assert.equal(await nonce(), nonceBefore, 'a transaction was sent while the latest block was one second short of completedAt');
  await testClient.setNextBlockTimestamp({ timestamp: completedAt });
  await testClient.mine({ blocks: 1 });
  const s = await pending;
  assert.equal(await nonce(), nonceBefore + 1);
  assert.ok((await pub.getBlock({ blockNumber: s.blockNumber })).timestamp >= completedAt);
  const r = await readBack({ rpcUrl, manifest, vaultAbi, bundle, txHash: s.txHash });
  assert.equal(r.settled, true);
  assert.equal(s.orderId, orderId.toLowerCase());
});

test('the relayer gives up with ChainBehindResult when the chain stays behind the result, and sends nothing', async () => {
  const { orderId, bundle, pub, nonce } = await orderAheadOfChain();
  const nonceBefore = await nonce();
  await assert.rejects(
    settle({ rpcUrl, manifest, vaultAbi, relayerKey: localDevKey(31337), bundle, chainTime: { timeoutMs: 1_500, pollMs: 100 } }),
    (err: unknown) => {
      assert.ok(err instanceof ChainBehindResult);
      assert.match(err.message, /^no block at or after the result's completedAt was seen within 1500 ms$/);
      assert.ok(!err.message.includes(bundle.records.result.message.completedAt as string), 'the message prints completedAt');
      assert.doesNotMatch(err.message, /\d{9,}/, 'the message prints a timestamp');
      return true;
    },
  );
  assert.equal(await nonce(), nonceBefore);
  assert.equal(await pub.readContract({ address: manifest.settlementVault, abi: vaultAbi, functionName: 'settledOrders', args: [orderId] }), false);
});

test('the pre-settle checks pass for a bundle as signed, and each fails alone for another created order, another fee, a needle in the calldata, an invoice value in the bundle, or another expected winner; a manifest whose pins differ from the selected provider fails verifyctl Stage 1 or 2 and every check that relies on the records', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const invoice = parseInvoice(scenarioInvoice);
  const base = { manifest, bundle, createdOrderId: orderId as Hex, expect: { winner: 'alpha', fee: 3_000_000n }, invoice, vaultAbi, calldataNeedles: [...fieldNameNeedles(invoiceFields), ...invoiceValueNeedles(invoice), ...VERDICT_NEEDLES] };
  const failing = async (over: Partial<typeof base>) => Object.entries((await preSettleChecks({ ...base, ...over })).checks).filter(([, ok]) => !ok).map(([k]) => k);
  assert.deepEqual(await failing({}), []);
  assert.deepEqual(await failing({ createdOrderId: `0x${'4'.repeat(64)}` }), ['orderId']);
  assert.deepEqual(await failing({ expect: { winner: 'alpha', fee: 3_000_001n } }), ['fee']);
  assert.deepEqual(await failing({ expect: { winner: 'beta', fee: 3_000_000n } }), ['winner']);
  const other = `0x${'5'.repeat(40)}` as Hex;
  const pinned = (change: object) => ({ ...manifest, providers: { ...manifest.providers, alpha: { ...manifest.providers.alpha, ...change } } });
  const relying = ['winner', 'orderId', 'fee', 'calldataClean'];
  assert.deepEqual(await failing({ manifest: pinned({ payoutRecipient: other }) }), ['stage2', ...relying]);
  assert.deepEqual(await failing({ manifest: pinned({ signer: other }) }), ['stage1', ...relying]);
  assert.deepEqual(await failing({ calldataNeedles: [{ label: 'the order id', text: orderId.slice(2, 40) }] }), ['calldataClean']);
  assert.deepEqual(await failing({ bundle: { ...bundle, decisionRationale: `${bundle.decisionRationale}; ${invoice.vendor_name}` } }), ['bundleHoldsNoValue']);
});

test('a manifest naming another losing signer, bank authority, release authority or buyer, or a bundle with another result-opening salt, fails verifyctl Stage 1 or 2 on the host: the pre-settle checks fail and settle sends nothing', async (t) => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const invoice = parseInvoice(scenarioInvoice);
  const other = `0x${'7'.repeat(40)}` as Hex;
  const salted = structuredClone(bundle);
  salted.openings.result.resultOutcomeSalt = `0x${'9'.repeat(64)}`;
  const cases: [string, Manifest, WireAuditBundle, string][] = [
    ['the losing provider\'s signer', { ...manifest, providers: { ...manifest.providers, beta: { ...manifest.providers.beta, signer: other } } }, bundle, 'stage1'],
    ['the bank authority', { ...manifest, bankAuthority: other }, bundle, 'stage1'],
    ['the release authority', { ...manifest, releaseAuthority: other }, bundle, 'stage1'],
    ['the buyer', { ...manifest, buyerAgent: other }, bundle, 'stage1'],
    ['the result-opening salt', manifest, salted, 'stage2'],
  ];
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const relayer = localDevAccount(31337);
  for (const [label, m, b, stage] of cases) await t.test(label, async () => {
    const p = await preSettleChecks({ manifest: m, bundle: b, createdOrderId: orderId, expect: { winner: 'alpha', fee: 3_000_000n }, invoice, vaultAbi, calldataNeedles: [] });
    assert.deepEqual(Object.entries(p.checks).filter(([, ok]) => !ok).map(([k]) => k), [stage, 'winner', 'orderId', 'fee', 'calldataClean'], label);
    assert.equal(p.calldata, undefined, label);
    const nonce = await pub.getTransactionCount({ address: relayer.address });
    await alignBlockTime();
    // The message names the stage, then each failure by code and field name only: no address or salt.
    const failure = '[A-Z_]+ [A-Za-z.]+(?: <= [A-Za-z.]+)?';
    const shape = new RegExp(`^verifyctl ${stage === 'stage1' ? 'Stage 1' : 'Stage 2'} fails: ${failure}(?:, ${failure})*$`);
    // The RPC URL is a recording endpoint, closed before its record is read: no request of any kind.
    const rec = await recordingEndpoint();
    try {
      await assert.rejects(
        settle({ rpcUrl: rec.url, manifest: m, vaultAbi, relayerKey: localDevKey(31337), bundle: b }),
        (err: unknown) => err instanceof LocalChecksFailed && shape.test(err.message) && !/7{8}|9{8}/.test(err.message),
        label,
      );
    } finally {
      await rec.close();
    }
    assert.deepEqual(rec.requests, [], `a request reached the RPC endpoint: ${label}`);
    assert.equal(await pub.getTransactionCount({ address: relayer.address }), nonce, label);
  });
});
