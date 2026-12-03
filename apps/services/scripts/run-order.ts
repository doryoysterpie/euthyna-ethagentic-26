// CLI order runner, run on the host beside the compose stack:
//   node scripts/run-order.ts <order1|order2|order3|order4|order5|all> [--rpc URL]... [--manifest PATH]
//                             [--contracts-out DIR] [--out DIR]
// --rpc may be given up to three times; the relayer tries the URLs in order.
// For each scenario it sets the provider quote policies and the bank policy at runtime, creates the
// order inside vault-release, runs the buyer inside buyer-agent, settles the five records on chain as
// the relayer, reads the settlement back, checks what each party holds, and saves AuditBundle.json,
// calldata.json and settlement.json under <out>/<scenario>-<orderId>/. `all` runs the five scenarios
// in order on the same containers, checks that none restarted, and runs docker/check-isolation.sh.
// The RPC URL and the manifest are inputs; the relayer key is RELAYER_PRIVATE_KEY, or the local
// development account on chain 31337 only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { invoiceFields, MATCH, MISMATCH, type FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import type { BuyerOutcome, ProviderName } from '../src/buyer/flow.ts';
import { loadPinned } from '../src/config.ts';
import { loadArtifact, relayerAccount } from '../src/chain/contracts.ts';
import { fieldNameNeedles, findLeaks, invoiceValueNeedles, saltNeedles, VERDICT_NEEDLES } from '../src/chain/leak.ts';
import { loadManifest } from '../src/chain/manifest.ts';
import { decodeSettleCalldata, readBack, settle } from '../src/chain/settle.ts';
import { parseInvoice } from '../src/vault/orders.ts';

const ALLOWED: FieldName[] = ['vendor_id', 'payee_account_ref'];
const BANK_POLICY = { allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 };
const quote = (fee: string, requiredFields: readonly FieldName[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });
const NINE = quote('2000000', invoiceFields);
const scenariosDir = resolve(import.meta.dirname, '../scenarios');

interface Scenario {
  readonly alpha: ReturnType<typeof quote>;
  readonly beta: ReturnType<typeof quote>;
  readonly invoice: string;
  readonly firstRequest?: FieldName[];
  readonly expect: { winner: ProviderName; fee: bigint; verdict: number; bankStatus: string } | 'NO_ELIGIBLE_PROVIDER';
}

const SCENARIOS: Record<string, Scenario> = {
  order1: { alpha: NINE, beta: quote('4000000', ALLOWED), invoice: 'invoice.json', expect: { winner: 'beta', fee: 4_000_000n, verdict: MATCH, bankStatus: 'CHECK_MATCHED' } },
  order2: {
    alpha: NINE,
    beta: quote('4000000', ALLOWED),
    invoice: 'invoice.json',
    firstRequest: ['vendor_id', 'customer_name'],
    expect: { winner: 'beta', fee: 4_000_000n, verdict: MATCH, bankStatus: 'CHECK_MATCHED' },
  },
  order3: { alpha: NINE, beta: quote('6500000', ALLOWED), invoice: 'invoice.json', expect: 'NO_ELIGIBLE_PROVIDER' },
  order4: { alpha: quote('3000000', ALLOWED), beta: quote('4000000', ALLOWED), invoice: 'invoice.json', expect: { winner: 'alpha', fee: 3_000_000n, verdict: MATCH, bankStatus: 'CHECK_MATCHED' } },
  order5: {
    alpha: NINE,
    beta: quote('4000000', ALLOWED),
    invoice: 'invoice-substituted-account.json',
    expect: { winner: 'beta', fee: 4_000_000n, verdict: MISMATCH, bankStatus: 'HOLD_FOR_MANUAL_CALLBACK' },
  },
};
const ORDER = ['order1', 'order2', 'order3', 'order4', 'order5'];

const root = resolve(import.meta.dirname, '../../..');
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rpc: { type: 'string', multiple: true, default: ['http://127.0.0.1:8545'] },
    manifest: { type: 'string', default: resolve(root, 'deployment-manifest.anvil.json') },
    'contracts-out': { type: 'string', default: resolve(root, 'contracts/out') },
    out: { type: 'string', default: resolve(import.meta.dirname, '../out') },
  },
});
const requested = positionals[0];
if (requested === undefined || (requested !== 'all' && !(requested in SCENARIOS))) {
  console.error(`usage: run-order.ts <${[...ORDER, 'all'].join('|')}> [--rpc URL]... [--manifest PATH] [--contracts-out DIR] [--out DIR]`);
  process.exit(2);
}

function run(cmd: string, args: string[], input = ''): string {
  return execFileSync(cmd, args, { cwd: root, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}
const compose = (service: string, args: string[], input?: string) => run('docker', ['compose', 'exec', '-T', service, ...args], input);
const node = (service: string, args: string[], input?: string) => compose(service, ['node', ...args], input);
const bankScan = (orderId: Hex, text: string) =>
  (JSON.parse(node('vault-release', ['src/vault/bankctl.ts', 'scan', orderId], text)) as { hits: string[] }).hits;

const manifest = loadManifest(values.manifest);
const pinned = loadPinned(resolve(root, 'docker/addresses.json'));
const vaultAbi = loadArtifact(values['contracts-out'], 'SettlementVault').abi;
const asJson = (v: unknown) => `${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)}\n`;

async function runScenario(name: string): Promise<{ name: string; orderId: Hex; ok: boolean; summary: Record<string, unknown> }> {
  const sc = SCENARIOS[name]!;
  const invoiceText = readFileSync(join(scenariosDir, sc.invoice), 'utf8');
  const invoice = parseInvoice(JSON.parse(invoiceText));

  // Quotes and policy change at runtime; nothing restarts.
  node('provider-alpha', ['src/provider/providerctl.ts', 'set-policy'], JSON.stringify(sc.alpha));
  node('provider-beta', ['src/provider/providerctl.ts', 'set-policy'], JSON.stringify(sc.beta));
  node('vault-release', ['src/vault/bankctl.ts', 'set-policy'], JSON.stringify(BANK_POLICY));
  const { orderId } = JSON.parse(node('vault-release', ['src/vault/bankctl.ts', 'create-order'], invoiceText)) as { orderId: Hex };

  const buyerArgs = ['src/buyer/buyer.ts', 'run-order', orderId, '--keep-responses', ...(sc.firstRequest ? ['--first-request', sc.firstRequest.join(',')] : [])];
  const outcome = JSON.parse(node('buyer-agent', buyerArgs)) as BuyerOutcome;
  const reservation = JSON.parse(node('vault-release', ['src/vault/bankctl.ts', 'show-reservation', orderId])) as { state: string; names: string[] } | null;

  // 8b, buyer: nothing it received, stored or logged carries one of this order's values or value salts.
  const buyerStore = compose('buyer-agent', ['sh', '-c', 'cat /data/buyer/* 2>/dev/null || true']);
  const buyerLog = run('docker', ['compose', 'logs', '--no-color', 'buyer-agent']);
  const buyerHits = bankScan(orderId, [JSON.stringify(outcome), buyerStore, buyerLog].join('\n'));

  // 8b, providers: by delivery row and value salt, never by scanning a whole store.
  const held = (p: ProviderName) => {
    const dump = node(`provider-${p}`, ['src/provider/providerctl.ts', 'deliveries', orderId]);
    const { deliveries, results } = JSON.parse(dump) as { deliveries: unknown[]; results: number };
    return { rows: deliveries.length, results, hits: bankScan(orderId, dump) };
  };
  const providers = { alpha: held('alpha'), beta: held('beta') };

  if (sc.expect === 'NO_ELIGIBLE_PROVIDER') {
    const checks = {
      halted: outcome.outcome === 'NO_ELIGIBLE_PROVIDER',
      nothingSent: outcome.outcome === 'NO_ELIGIBLE_PROVIDER' && outcome.outboundAfter === outcome.outboundBefore,
      noReservation: reservation === null,
      noDelivery: providers.alpha.rows === 0 && providers.beta.rows === 0,
      buyerHoldsNoValue: buyerHits.length === 0,
    };
    const ok = Object.values(checks).every(Boolean);
    return { name, orderId, ok, summary: { outcome: outcome.outcome, transaction: 'none', checks } };
  }
  if (outcome.outcome !== 'SETTLEABLE') return { name, orderId, ok: false, summary: { outcome } };
  const { bundle } = outcome;
  const expect = sc.expect;

  const settlement = await settle({ rpcUrl: values.rpc, manifest, vaultAbi, account: relayerAccount(manifest.chainId), bundle });
  const facts = await readBack({ rpcUrl: values.rpc, manifest, vaultAbi, bundle, txHash: settlement.txHash });
  const decoded = decodeSettleCalldata(vaultAbi, settlement.calldata);

  // 8c: what the calldata must not carry, and what the bundle must not carry.
  const o = bundle.openings;
  const needles = [
    ...fieldNameNeedles(invoiceFields),
    ...invoiceValueNeedles(invoice),
    ...VERDICT_NEEDLES,
    ...saltNeedles({ mandatePolicySalt: o.mandate.mandatePolicySalt, alphaQuoteFieldsSalt: o.alpha.quoteFieldsSalt, betaQuoteFieldsSalt: o.beta.quoteFieldsSalt, resultOutcomeSalt: o.result.resultOutcomeSalt }),
  ];
  const calldataHits = [...findLeaks(settlement.calldata, needles), ...findLeaks(JSON.stringify(decoded), needles)];
  const calldataValueSaltHits = bankScan(outcome.bundle.records.mandate.message.orderId as Hex, `${settlement.calldata}\n${JSON.stringify(decoded)}`);
  const bundleText = JSON.stringify(bundle);
  const bundleHits = bankScan(orderId, bundleText);

  const winner = providers[expect.winner];
  const loser = providers[expect.winner === 'alpha' ? 'beta' : 'alpha'];
  const permitted = ALLOWED.flatMap((f) => [`value of ${f}`, `value salt of ${f}`]).sort();
  const checks = {
    winner: outcome.winner === expect.winner,
    verdict: o.result.verdictCode === expect.verdict,
    bankStatus: outcome.bankStatus === expect.bankStatus,
    refusal:
      sc.firstRequest === undefined
        ? outcome.refusal === undefined
        : outcome.refusal?.status === 403 && outcome.refusal.code === 'FIELD_NOT_PERMITTED' && outcome.refusal.outboundAfter === outcome.refusal.outboundBefore,
    reservedForAllowedFields: reservation?.state === 'DELIVERED' && [...(reservation.names ?? [])].sort().join() === [...ALLOWED].sort().join(),
    paidExactFee: facts.transfer.value === expect.fee && facts.event.agreedFee === expect.fee,
    paidWinner: facts.transfer.to === pinned.providers[expect.winner].payout && facts.event.payoutRecipient === pinned.providers[expect.winner].payout,
    settled: facts.settled,
    anchoredEqualsRecomputed: facts.anchoredEvidence === facts.recomputedEvidence,
    eventEqualsRecomputed: facts.event.evidenceBundleHash === facts.recomputedEvidence,
    calldataClean: calldataHits.length === 0 && calldataValueSaltHits.length === 0 && !/verdict/i.test(JSON.stringify(decoded)),
    bundleHoldsNoValueOrValueSalt: bundleHits.length === 0,
    bundleHoldsMetadataSalts: [o.mandate.mandatePolicySalt, o.alpha.quoteFieldsSalt, o.beta.quoteFieldsSalt, o.result.resultOutcomeSalt].every((x) => bundleText.includes(x)),
    buyerHoldsNoValue: buyerHits.length === 0,
    winnerHoldsOneDeliveryOfTwoFields: winner.rows === 1 && winner.results === 1 && winner.hits.join() === permitted.join(),
    loserHoldsNothing: loser.rows === 0 && loser.results === 0 && loser.hits.length === 0,
  };

  const dir = join(values.out, `${name}-${orderId}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'AuditBundle.json'), asJson(bundle));
  writeFileSync(join(dir, 'calldata.json'), asJson({ to: manifest.settlementVault, calldata: settlement.calldata, decoded }));
  writeFileSync(
    join(dir, 'settlement.json'),
    asJson({ scenario: name, chainId: manifest.chainId, txHash: settlement.txHash, blockNumber: settlement.blockNumber, winner: outcome.winner, bankStatus: outcome.bankStatus, refusal: outcome.refusal, ...facts, calldataHits, bundleHits, buyerHits, providers: { alpha: { rows: providers.alpha.rows, results: providers.alpha.results, hits: providers.alpha.hits }, beta: { rows: providers.beta.rows, results: providers.beta.results, hits: providers.beta.hits } }, checks }),
  );
  const ok = Object.values(checks).every(Boolean);
  return {
    name,
    orderId,
    ok,
    summary: { winner: outcome.winner, fee: facts.transfer.value.toString(), verdict: o.result.verdictCode, bankStatus: outcome.bankStatus, txHash: settlement.txHash, anchoredEvidence: facts.anchoredEvidence, checks, saved: dir },
  };
}

// Container start times for this compose project (COMPOSE_PROJECT_NAME is honoured), to show no restart.
const startedAt = () => {
  const ids = run('docker', ['compose', 'ps', '-q', 'vault-release', 'buyer-agent', 'provider-alpha', 'provider-beta']).split('\n').filter(Boolean);
  if (ids.length !== 4) throw new Error(`expected four running services, found ${ids.length}`);
  return run('docker', ['inspect', '-f', '{{.Name}} {{.State.StartedAt}}', ...ids]);
};

const names = requested === 'all' ? ORDER : [requested];
const before = startedAt();
let ok = true;
for (const name of names) {
  try {
    const r = await runScenario(name);
    ok &&= r.ok;
    console.log(JSON.stringify({ scenario: r.name, orderId: r.orderId, ok: r.ok, ...r.summary }));
  } catch (err) {
    // A scenario that throws is reported as failed; the next scenario still runs.
    ok = false;
    const e = err as { message?: string; stderr?: string | Buffer };
    console.log(JSON.stringify({ scenario: name, ok: false, error: String(e.stderr ?? e.message ?? err).trim().split('\n').slice(-3).join(' ') }));
  }
}
if (requested === 'all') {
  const noRestart = startedAt() === before;
  let isolation = true;
  try {
    console.log(run('sh', ['docker/check-isolation.sh']));
  } catch (err) {
    console.log(String((err as { stdout?: string }).stdout ?? err));
    isolation = false;
  }
  console.log(JSON.stringify({ noRestartBetweenScenarios: noRestart, isolationCheck: isolation }));
  ok &&= noRestart && isolation;
}
process.exit(ok ? 0 : 1);
