// CLI order runner, run on the host beside the compose stack:
//   node scripts/run-order.ts <order1|order4> [--rpc URL] [--manifest PATH] [--contracts-out DIR]
//                             [--invoice PATH] [--out DIR]
// Sets the provider quote policies and the bank policy for the scenario, creates the order inside
// vault-release, runs the buyer inside buyer-agent, checks the outcome, settles the five records on
// chain as the relayer, reads the settlement back, checks it, and saves AuditBundle.json, the decoded
// calldata and the settlement facts under <out>/<scenario>-<orderId>/. The RPC URL and the manifest
// are inputs; the relayer key is RELAYER_PRIVATE_KEY, or the local development account on chain 31337
// only.
//
// Every container answer is read as JSON and checked before the run goes on. Every check that does not
// need the chain (winner, fee, the created order, the signed records' payout and fee, an audit bundle
// with no invoice value, calldata with no needle) runs before settleOrder is sent; the read-back checks
// run after. The run files are written only when every check passes. An error is reported as
// `run-order <scenario>: <step>: <reason>`, where the reason never quotes a container's output, the
// invoice, or an RPC answer.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { invoiceFields, type FieldName, type Invoice } from '@euthyna/shared';
import type { Abi, Hex } from 'viem';
import { CheckFailure } from '../src/buyer/checks.ts';
import type { BuyerOutcome } from '../src/buyer/flow.ts';
import { loadArtifact, relayerAccount } from '../src/chain/contracts.ts';
import { fieldNameNeedles, invoiceValueNeedles, saltNeedles, VERDICT_NEEDLES } from '../src/chain/leak.ts';
import { loadManifest, type Manifest } from '../src/chain/manifest.ts';
import { saveRunFiles } from '../src/chain/outputs.ts';
import { preSettleChecks } from '../src/chain/run-checks.ts';
import { ChainBehindResult, decodeSettleCalldata, readBack, settle, settlementChecks } from '../src/chain/settle.ts';
import { parseInvoice } from '../src/vault/orders.ts';

const ALLOWED: FieldName[] = ['vendor_id', 'payee_account_ref'];
const BANK_POLICY = { allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 };
const SCENARIOS = {
  order1: {
    alpha: { fee: '2000000', requiredFields: [...invoiceFields], quoteTtlSeconds: 600 },
    beta: { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 },
    expect: { winner: 'beta', fee: 4_000_000n },
  },
  order4: {
    alpha: { fee: '3000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 },
    beta: { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 },
    expect: { winner: 'alpha', fee: 3_000_000n },
  },
} as const;

const root = resolve(import.meta.dirname, '../../..');
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rpc: { type: 'string', default: 'http://127.0.0.1:8545' },
    manifest: { type: 'string', default: resolve(root, 'deployment-manifest.anvil.json') },
    'contracts-out': { type: 'string', default: resolve(root, 'contracts/out') },
    invoice: { type: 'string', default: resolve(import.meta.dirname, '../scenarios/invoice.json') },
    out: { type: 'string', default: resolve(import.meta.dirname, '../out') },
  },
});
const name = positionals[0];
if (name !== 'order1' && name !== 'order4') {
  console.error('usage: run-order.ts <order1|order4> [--rpc URL] [--manifest PATH] [--contracts-out DIR] [--invoice PATH] [--out DIR]');
  process.exit(2);
}
const scenario = SCENARIOS[name];

/** A stop whose reason is safe to print: it names a step and a cause, never a value. */
class Stop extends Error {}

/** The reason printed for an error: a Stop's or a check's own message, otherwise only the error's kind. */
function reason(err: unknown): string {
  if (err instanceof Stop || err instanceof CheckFailure || err instanceof ChainBehindResult) return err.message;
  return `failed (${err instanceof Error ? err.constructor.name : typeof err})`;
}

let step = 'start';
async function at<T>(s: string, body: () => T | Promise<T>): Promise<T> {
  step = s;
  return body();
}

/** Runs a node command in a service; its output is returned to the caller only, never printed. */
function compose(service: string, args: string[], input?: string): string {
  try {
    return execFileSync('docker', ['compose', 'exec', '-T', service, 'node', ...args], {
      cwd: root,
      input: input ?? '',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    throw new Stop(`the container command exited ${typeof status === 'number' ? status : 'abnormally'}`);
  }
}

/** A container's answer read as a JSON object; one that is empty or not one stops the run without quoting it. */
function answer(text: string): Record<string, unknown> {
  if (text === '') throw new Stop('the answer is empty');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Stop('the answer is not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Stop('the answer is not a JSON object');
  return value as Record<string, unknown>;
}

function readInvoice(path: string): { text: string; invoice: Invoice } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Stop('the file cannot be read');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Stop('the file is not JSON');
  }
  try {
    return { text, invoice: parseInvoice(raw) };
  } catch {
    throw new Stop('the file is not a valid invoice');
  }
}

function failed(checks: Record<string, boolean>): string[] {
  return Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
}

async function main(): Promise<number> {
  const manifest: Manifest = await at('manifest', () => loadManifest(values.manifest));
  const vaultAbi: Abi = await at('contracts', () => loadArtifact(values['contracts-out'], 'SettlementVault').abi);
  const { text: invoiceText, invoice } = await at('invoice', () => readInvoice(values.invoice));

  // Scenario set-up inside the containers: each policy is read back from the container's answer.
  for (const provider of ['alpha', 'beta'] as const) {
    const policy = scenario[provider];
    await at(`provider-${provider} set-policy`, () => {
      const set = answer(compose(`provider-${provider}`, ['src/provider/providerctl.ts', 'set-policy'], JSON.stringify(policy)));
      const same = set.fee === policy.fee && JSON.stringify(set.requiredFields) === JSON.stringify(policy.requiredFields);
      if (!same) throw new Stop('the policy read back is not the one set');
    });
  }
  await at('bank set-policy', () => {
    const set = answer(compose('vault-release', ['src/vault/bankctl.ts', 'set-policy'], JSON.stringify(BANK_POLICY)));
    if (typeof set.policyFile !== 'string') throw new Stop('the answer names no policy file');
  });
  const orderId = await at('create-order', () => {
    const id = answer(compose('vault-release', ['src/vault/bankctl.ts', 'create-order'], invoiceText)).orderId;
    if (typeof id !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(id)) throw new Stop('the answer names no order');
    return id as Hex;
  });

  // The buyer's side runs where the buyer key lives.
  const outcome = await at('buyer run-order', () => {
    const o = answer(compose('buyer-agent', ['src/buyer/buyer.ts', 'run-order', orderId])) as unknown as BuyerOutcome;
    if (o.outcome !== 'SETTLEABLE' && o.outcome !== 'NO_ELIGIBLE_PROVIDER') throw new Stop('the answer names no outcome');
    if (o.outcome === 'SETTLEABLE' && (typeof o.bundle !== 'object' || o.bundle === null)) throw new Stop('the answer holds no audit bundle');
    return o;
  });
  if (outcome.outcome !== 'SETTLEABLE') {
    console.log(JSON.stringify({ scenario: name, orderId, outcome: outcome.outcome }));
    return 1;
  }
  const { bundle } = outcome;

  // Every check that needs no chain, before anything is sent. The calldata must not carry the nine
  // field names, any invoice value, a verdict word, or any salt.
  const o = bundle.openings;
  const needles = [
    ...fieldNameNeedles(invoiceFields),
    ...invoiceValueNeedles(invoice),
    ...VERDICT_NEEDLES,
    ...saltNeedles({
      mandatePolicySalt: o?.mandate?.mandatePolicySalt ?? '0x',
      alphaQuoteFieldsSalt: o?.alpha?.quoteFieldsSalt ?? '0x',
      betaQuoteFieldsSalt: o?.beta?.quoteFieldsSalt ?? '0x',
      resultOutcomeSalt: o?.result?.resultOutcomeSalt ?? '0x',
    }),
  ];
  const pre = await at('pre-settle checks', () => {
    const p = preSettleChecks({ bundle, winner: outcome.winner, createdOrderId: orderId, expect: scenario.expect, invoice, vaultAbi, calldataNeedles: needles });
    const bad = failed(p.checks);
    if (bad.length > 0 || p.expectation === undefined || p.calldata === undefined) throw new Stop(`failed: ${bad.join(', ')}`);
    return { expectation: p.expectation, calldata: p.calldata, checks: p.checks };
  });

  // The relayer settles and reads back; the read-back is bound to the signed records.
  const account = relayerAccount(manifest.chainId);
  const settlement = await at('settle', () => settle({ rpcUrl: values.rpc, manifest, vaultAbi, account, bundle }));
  const facts = await at('read back', () => readBack({ rpcUrl: values.rpc, manifest, vaultAbi, bundle, txHash: settlement.txHash }));
  const checks = {
    ...pre.checks,
    calldataAsChecked: settlement.calldata.toLowerCase() === pre.calldata.toLowerCase(),
    settledOrder: settlement.orderId.toLowerCase() === orderId.toLowerCase(),
    ...settlementChecks(manifest, facts, pre.expectation),
  };
  const ok = failed(checks).length === 0;

  const dir = join(values.out, `${name}-${orderId}`);
  if (ok) {
    const decoded = decodeSettleCalldata(vaultAbi, settlement.calldata);
    const asJson = (v: unknown) => `${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)}\n`;
    await at('save run files', () =>
      saveRunFiles(dir, {
        'AuditBundle.json': asJson(bundle),
        'calldata.json': asJson({ to: manifest.settlementVault, calldata: settlement.calldata, decoded }),
        'settlement.json': asJson({ scenario: name, chainId: manifest.chainId, txHash: settlement.txHash, blockNumber: settlement.blockNumber, winner: outcome.winner, bankStatus: outcome.bankStatus, ...facts, checks }),
      }),
    );
  }
  console.log(
    JSON.stringify({
      scenario: name,
      orderId,
      winner: outcome.winner,
      fee: facts.transfer.value.toString(),
      payout: facts.transfer.to,
      txHash: settlement.txHash,
      anchoredEvidence: facts.anchoredEvidence,
      recomputedEvidence: facts.recomputedEvidence,
      bankStatus: outcome.bankStatus,
      checks,
      ...(ok ? { saved: dir } : { failed: failed(checks) }),
      ok,
    }),
  );
  return ok ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(`run-order ${name}: ${step}: ${reason(err)}`);
  process.exitCode = 1;
}
