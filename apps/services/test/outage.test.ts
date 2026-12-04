// Integration test on a local Anvil chain: verifyctl on a settled order through the three outage
// modes of scripts/outage.ts. Needs `anvil` on PATH, the contracts built under contracts/out and
// packages/verifier built (VERIFYCTL overrides the verifyctl path).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import type { Hex } from 'viem';
import { runOrder } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { localDevAccount } from '../src/chain/contracts.ts';
import { settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { runMode, type OutageInput, type OutageResult } from '../scripts/outage.ts';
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
  const s = await settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, account: localDevAccount(31337), bundle: out.bundle });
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
  assert.deepEqual(statuses(r), ['PASS', 'PASS', 'UNCONFIRMED'], JSON.stringify(r.stages));
  assert.notEqual(r.exitCode, 0);
  assert.ok(r.endpoints.every((e) => e.tried > 0 && e.carried === 0), JSON.stringify(r.endpoints));
  assert.deepEqual(r.statusLines, statusLinesOf(asReport(r)));
  assert.equal(r.statusLines.length, 4, 'the split line for Stages 1 and 2 is printed');
});

test('cached: all three down, Stage 3 plays back the saved receipt at the settlement block, with the verifier\'s own status lines', async () => {
  const r = await runMode(sw, 'cached', input);
  assert.deepEqual(statuses(r), ['PASS', 'PASS', 'CACHED'], JSON.stringify(r.stages));
  assert.equal(r.stages[2].blockNumber, blockNumber.toString());
  assert.ok(r.endpoints.every((e) => e.tried === 0), 'no endpoint was contacted');
  assert.deepEqual(r.statusLines, statusLinesOf(asReport(r)));
  assert.equal(r.statusLines.length, 4, 'the playback statement is printed');
});
