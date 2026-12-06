// Integration test on a local Anvil chain: verifyctl on a settled order through the three outage
// modes of scripts/outage.ts. Needs `anvil` on PATH, the contracts built under contracts/out and
// packages/verifier built (VERIFYCTL overrides the verifyctl path).

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import type { Hex } from 'viem';
import { runOrder } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { localDevKey } from '../src/chain/contracts.ts';
import { settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { departures, runMode, runnerSettled, type OutageInput, type OutageMode, type OutageResult } from '../scripts/outage.ts';
import { startRpcSwitch, type RpcSwitch } from '../scripts/rpc-switch.ts';
import { startAnvil, vaultAbi, type Chain } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const verifierDir = join(repoRoot, 'packages', 'verifier');

const buyerStore = openStore(':memory:');
migrateBuyerStore(buyerStore);

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let chain: Chain;
let sw: RpcSwitch;
let dir: string;
let input: OutageInput;
let blockNumber: bigint;
let statusLinesOf: (report: unknown) => string[];

const asJson = (v: unknown) => `${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)}\n`;

before(async () => {
  // The verifier's own status function, loaded from its build, to compare with what verifyctl printed.
  const statusModule = join(verifierDir, 'dist', 'src', 'report.js');
  ({ statusLines: statusLinesOf } = (await import(statusModule)) as { statusLines: (r: unknown) => string[] });

  chain = await startAnvil();
  w = await startWorld({ deployVault: chain.deployVault });
  sw = await startRpcSwitch(chain.rpcUrl);
  setQuotePolicy(w.providerDb.alpha, { fee: '2000000', requiredFields: ['vendor_id', 'payee_account_ref', 'customer_name'], quoteTtlSeconds: 600 });
  setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  const { orderId } = w.newOrder();
  const out = await runOrder(
    { domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store: buyerStore },
    orderId as Hex,
  );
  if (out.outcome !== 'SETTLEABLE') throw new Error(`expected a settleable order, got ${out.outcome}`);
  await chain.alignBlockTime(w.clock);
  const s = await settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, relayerKey: localDevKey(31337), bundle: out.bundle });
  blockNumber = s.blockNumber;

  dir = mkdtempSync(join(tmpdir(), 'outage-'));
  const providers = {
    alpha: { signer: w.pinned.providers.alpha.signer, payoutRecipient: w.pinned.providers.alpha.payout },
    beta: { signer: w.pinned.providers.beta.signer, payoutRecipient: w.pinned.providers.beta.payout },
  };
  writeFileSync(join(dir, 'manifest.json'), asJson({ ...chain.manifest, providers }));
  writeFileSync(join(dir, 'order.json'), asJson(out.bundle));
  input = {
    verifyctl: resolve(process.env.VERIFYCTL ?? join(verifierDir, 'bin', 'verifyctl.js')),
    manifest: join(dir, 'manifest.json'),
    bundle: join(dir, 'order.json'),
    tx: s.txHash,
    out: join(dir, 'out'),
  };
});
after(async () => {
  await sw?.close();
  w?.close();
  chain?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const statuses = (r: OutageResult) => r.stages.map((s) => s.status);
const asReport = (r: OutageResult) => ({ stage1: r.stages[0], stage2: r.stages[1], stage3: r.stages[2], fees: {} });

test('failover: endpoint 1 down and endpoint 2 stalled, verifyctl confirms all three stages through endpoint 3 and saves the receipt cache', async () => {
  const r = await runMode(sw, 'failover', input);
  assert.deepEqual(departures(r), [], 'the result departs from its mode');
  assert.deepEqual(statuses(r), ['PASS', 'PASS', 'PASS'], JSON.stringify(r.stages));
  assert.equal(r.exitCode, 0);
  assert.equal(r.stages[2].blockNumber, blockNumber.toString());
  assert.ok(r.endpoints[0]!.tried > 0 && r.endpoints[0]!.carried === 0, 'endpoint 1 tried, carried nothing');
  assert.ok(r.endpoints[1]!.tried > 0 && r.endpoints[1]!.carried === 0, 'endpoint 2 tried, carried nothing');
  assert.ok(r.endpoints[2]!.carried > 0, 'endpoint 3 carried the reads');
  assert.ok(existsSync(join(input.out, 'order.receipt-cache.json')), 'receipt cache saved');
  assert.deepEqual(r.statusLines, statusLinesOf(asReport(r)));
});

test('unconfirmed: all three down, Stages 1 and 2 pass locally, Stage 3 is unconfirmed, with the verifier\'s own status lines', async () => {
  const r = await runMode(sw, 'unconfirmed', input);
  assert.deepEqual(departures(r), [], 'the result departs from its mode');
  assert.deepEqual(statuses(r), ['PASS', 'PASS', 'UNCONFIRMED'], JSON.stringify(r.stages));
  assert.notEqual(r.exitCode, 0);
  assert.ok(r.endpoints.every((e) => e.tried > 0 && e.carried === 0), JSON.stringify(r.endpoints));
  assert.deepEqual(r.statusLines, statusLinesOf(asReport(r)));
  assert.equal(r.statusLines.length, 4, 'the split line for Stages 1 and 2 is printed');
});

test('cached: all three down, Stage 3 plays back the saved receipt at the settlement block, with the verifier\'s own status lines', async () => {
  const r = await runMode(sw, 'cached', input);
  assert.deepEqual(departures(r), [], 'the result departs from its mode');
  assert.deepEqual(statuses(r), ['PASS', 'PASS', 'CACHED'], JSON.stringify(r.stages));
  assert.equal(r.stages[2].blockNumber, blockNumber.toString());
  assert.ok(r.endpoints.every((e) => e.tried === 0), 'no endpoint was contacted');
  assert.deepEqual(r.statusLines, statusLinesOf(asReport(r)));
  assert.equal(r.statusLines.length, 4, 'the playback statement is printed');
});

/** A result that shows `mode` exactly, for the departure checks below. */
function shown(mode: OutageMode): OutageResult {
  const e = (tried: number, carried: number) => ({ url: 'http://127.0.0.1:1', state: 'up' as const, received: tried, forwarded: carried, tried, carried });
  const stage = (status: string) => ({ status, failures: [] });
  const stages = mode === 'failover' ? ['PASS', 'PASS', 'PASS'] : mode === 'unconfirmed' ? ['PASS', 'PASS', 'UNCONFIRMED'] : ['PASS', 'PASS', 'CACHED'];
  return {
    mode,
    endpoints: mode === 'failover' ? [e(1, 0), e(1, 0), e(3, 3)] : mode === 'unconfirmed' ? [e(1, 0), e(1, 0), e(1, 0)] : [e(0, 0), e(0, 0), e(0, 0)],
    stages: stages.map(stage) as unknown as OutageResult['stages'],
    statusLines: mode === 'failover' ? [] : ['a', 'b', 'c', 'd'],
    exitCode: mode === 'failover' ? 0 : 1,
  };
}

test('departures: a result that shows its mode has none, and each way of not showing it is named', () => {
  for (const mode of ['failover', 'unconfirmed', 'cached'] as const) assert.deepEqual(departures(shown(mode)), [], mode);
  const with_ = (mode: OutageMode, change: (r: OutageResult) => object) => departures({ ...shown(mode), ...change(shown(mode)) } as OutageResult);
  const endpoints = (r: OutageResult, i: number, tried: number, carried: number) => r.endpoints.map((e, j) => (j === i ? { ...e, tried, carried } : e));
  assert.match(with_('failover', (r) => ({ endpoints: endpoints(r, 1, 0, 0) })).join(), /endpoint use/, 'failover: endpoint 2 never tried');
  assert.match(with_('failover', (r) => ({ endpoints: endpoints(r, 0, 0, 0) })).join(), /endpoint use/, 'failover: endpoint 1 never tried');
  assert.match(with_('failover', (r) => ({ endpoints: endpoints(r, 1, 1, 1) })).join(), /endpoint use/, 'failover: endpoint 2 carried a call');
  assert.match(with_('failover', () => ({ exitCode: 1 })).join(), /verifyctl exit 1/);
  assert.match(with_('unconfirmed', () => ({ exitCode: 0 })).join(), /verifyctl exit 0/);
  assert.match(with_('cached', () => ({ exitCode: 0 })).join(), /verifyctl exit 0/);
  assert.match(with_('unconfirmed', (r) => ({ endpoints: endpoints(r, 2, 0, 0) })).join(), /endpoint use/, 'unconfirmed: endpoint 3 never tried');
  assert.match(with_('cached', (r) => ({ endpoints: endpoints(r, 0, 1, 0) })).join(), /endpoint use/, 'cached: an endpoint contacted');
  assert.match(with_('cached', () => ({ stages: [{ status: 'PASS' }, { status: 'PASS' }, { status: 'PASS' }] })).join(), /stages PASS, PASS, PASS/);
  assert.match(with_('unconfirmed', () => ({ statusLines: ['a'] })).join(), /1 status lines/);
});

test('a verifyctl that prints no report is named by its exit status, without quoting what it printed', async () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'outage-stub-'));
  const marker = 'verifyctl-stderr-marker';
  const stub = join(stubDir, 'verifyctl.js');
  writeFileSync(stub, `process.stderr.write(${JSON.stringify(marker)}); process.exitCode = 2;\n`);
  chmodSync(stub, 0o755);
  try {
    await assert.rejects(runMode(sw, 'unconfirmed', { ...input, verifyctl: stub }), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'verifyctl printed no report in mode unconfirmed (exit 2, text on stderr)');
      return true;
    });
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
});

test('an unknown --mode is refused without repeating it', () => {
  const marker = 'mode-input-marker';
  const r = spawnSync(process.execPath, [resolve(import.meta.dirname, '..', 'scripts', 'outage.ts'), '--rpc', 'http://127.0.0.1:9', '--manifest', 'm', '--bundle', 'b', '--tx', 't', '--out', 'o', '--mode', marker], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--mode must be failover, unconfirmed, cached or all/);
  assert.ok(!r.stderr.includes(marker), 'the refusal repeats its input');
});

test('runnerSettled: exit 0 with a result line reporting every check and a transaction; anything else is not settled', () => {
  const tx = `0x${'ab'.repeat(32)}`;
  const line = (v: object) => `starting\n${JSON.stringify({ scenario: 'order1', ...v })}\n`;
  assert.equal(runnerSettled({ status: 0, stdout: line({ ok: true, txHash: tx }) }), true);
  const checkpoint = line({ settlementTx: tx });
  const success = line({ ok: true, txHash: tx });
  assert.equal(runnerSettled({ status: 0, stdout: checkpoint + success }), true, 'settled result after signing was missed');
  assert.equal(runnerSettled({ status: 0, stdout: checkpoint }), false, 'signing alone counted as settlement');
  assert.equal(runnerSettled({ status: 0, stdout: success + success }), false, 'duplicate results counted as one settlement');
  assert.equal(runnerSettled({ status: 1, stdout: line({ ok: true, txHash: tx }) }), false, 'a nonzero exit');
  assert.equal(runnerSettled({ status: 0, stdout: line({ ok: false, txHash: tx }) }), false, 'a failed check');
  assert.equal(runnerSettled({ status: 0, stdout: line({ ok: true }) }), false, 'no transaction');
  assert.equal(runnerSettled({ status: 0, stdout: '' }), false, 'no output');
  assert.equal(runnerSettled({ status: 0, stdout: '{"scenario" not json\n' }), false, 'a result line that is not JSON');
});
