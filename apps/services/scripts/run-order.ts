// CLI order runner, run on the host beside the compose stack:
//   node scripts/run-order.ts <order1|order4> [--rpc URL] [--manifest PATH] [--contracts-out DIR]
//                             [--invoice PATH] [--out DIR]
// Sets the provider quote policies and the bank policy for the scenario, creates the order inside
// vault-release, runs the buyer inside buyer-agent, settles the five records on chain as the relayer,
// reads the settlement back, and saves AuditBundle.json, the decoded calldata and the settlement
// facts under <out>/<scenario>-<orderId>/. The RPC URL and the manifest are inputs; the relayer key is
// RELAYER_PRIVATE_KEY, or the local development account on chain 31337 only.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { invoiceFields, type FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import type { BuyerOutcome } from '../src/buyer/flow.ts';
import { loadArtifact, relayerAccount } from '../src/chain/contracts.ts';
import { fieldNameNeedles, findLeaks, invoiceValueNeedles, saltNeedles, VERDICT_NEEDLES } from '../src/chain/leak.ts';
import { loadManifest } from '../src/chain/manifest.ts';
import { saveRunFiles } from '../src/chain/outputs.ts';
import { decodeSettleCalldata, readBack, settle } from '../src/chain/settle.ts';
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

function compose(service: string, args: string[], input?: string): string {
  return execFileSync('docker', ['compose', 'exec', '-T', service, 'node', ...args], {
    cwd: root,
    input: input ?? '',
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

/** A container's answer read as JSON; one that is empty or not JSON stops the run, named by its step without quoting it. */
function answer<T>(step: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${step}: the answer is ${text === '' ? 'empty' : 'not JSON'}`);
  }
}

const manifest = loadManifest(values.manifest);
const vaultAbi = loadArtifact(values['contracts-out'], 'SettlementVault').abi;
const invoiceText = readFileSync(values.invoice, 'utf8');
const invoice = parseInvoice(JSON.parse(invoiceText));

// Scenario set-up inside the containers.
compose('provider-alpha', ['src/provider/providerctl.ts', 'set-policy'], JSON.stringify(scenario.alpha));
compose('provider-beta', ['src/provider/providerctl.ts', 'set-policy'], JSON.stringify(scenario.beta));
compose('vault-release', ['src/vault/bankctl.ts', 'set-policy'], JSON.stringify(BANK_POLICY));
const { orderId } = answer<{ orderId: Hex }>('create-order', compose('vault-release', ['src/vault/bankctl.ts', 'create-order'], invoiceText));

// The buyer's side runs where the buyer key lives.
const outcome = answer<BuyerOutcome>('buyer run-order', compose('buyer-agent', ['src/buyer/buyer.ts', 'run-order', orderId]));
if (outcome.outcome !== 'SETTLEABLE') {
  console.log(JSON.stringify({ scenario: name, orderId, outcome: outcome.outcome, decisionRationale: outcome.decisionRationale }));
  process.exit(1);
}
const { bundle } = outcome;

// The relayer settles and reads back.
const account = relayerAccount(manifest.chainId);
const settlement = await settle({ rpcUrl: values.rpc, manifest, vaultAbi, account, bundle });
const facts = await readBack({ rpcUrl: values.rpc, manifest, vaultAbi, bundle, txHash: settlement.txHash });
const decoded = decodeSettleCalldata(vaultAbi, settlement.calldata);

// What the calldata must not carry: the nine field names, the nine values, a verdict, or any salt.
const o = bundle.openings;
const needles = [
  ...fieldNameNeedles(invoiceFields),
  ...invoiceValueNeedles(invoice),
  ...VERDICT_NEEDLES,
  ...saltNeedles({
    mandatePolicySalt: o.mandate.mandatePolicySalt,
    alphaQuoteFieldsSalt: o.alpha.quoteFieldsSalt,
    betaQuoteFieldsSalt: o.beta.quoteFieldsSalt,
    resultOutcomeSalt: o.result.resultOutcomeSalt,
  }),
];
const calldataHits = [...findLeaks(settlement.calldata, needles), ...findLeaks(JSON.stringify(decoded), needles)];
const verdictKey = /verdict/i.test(JSON.stringify(decoded));
const bundleHits = findLeaks(JSON.stringify(bundle), invoiceValueNeedles(invoice));

const checks = {
  winner: outcome.winner === scenario.expect.winner,
  paidExactFee: facts.transfer.value === scenario.expect.fee && facts.event.agreedFee === scenario.expect.fee,
  paidWinner: facts.transfer.to === facts.event.payoutRecipient && facts.transfer.from === manifest.settlementVault,
  settled: facts.settled,
  anchoredEqualsRecomputed: facts.anchoredEvidence === facts.recomputedEvidence,
  eventEqualsRecomputed: facts.event.evidenceBundleHash === facts.recomputedEvidence,
  calldataClean: calldataHits.length === 0 && !verdictKey,
  bundleHoldsNoValue: bundleHits.length === 0,
};

const dir = join(values.out, `${name}-${orderId}`);
const asJson = (v: unknown) => `${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)}\n`;
saveRunFiles(dir, {
  'AuditBundle.json': asJson(bundle),
  'calldata.json': asJson({ to: manifest.settlementVault, calldata: settlement.calldata, decoded }),
  'settlement.json': asJson({ scenario: name, chainId: manifest.chainId, txHash: settlement.txHash, blockNumber: settlement.blockNumber, winner: outcome.winner, bankStatus: outcome.bankStatus, ...facts, calldataHits, bundleHits, checks }),
});

const ok = Object.values(checks).every(Boolean);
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
    calldataHits: calldataHits.length,
    checks,
    saved: dir,
    ok,
  }),
);
process.exit(ok ? 0 : 1);
