// CLI order runner, run on the host beside the compose stack:
//   node scripts/run-order.ts <order1|order2|order3|order4|order5|all> --deployment DIR [--rpc http(s)://...]... [--contracts-out DIR]
//                             [--invoice PATH] [--out DIR]
// Sets the provider quote policies and the bank policy for the scenario, creates the order inside
// vault-release, runs the buyer inside buyer-agent, checks the outcome, settles the five records on
// chain as the relayer, reads the settlement back, checks it, and saves AuditBundle.json, the decoded
// calldata and the settlement facts under <out>/<scenario>-<orderId>/. The RPC URL and the deployment
// directory deploy-local printed (its manifest.json is read) are inputs; the relayer key is
// RELAYER_PRIVATE_KEY, or the local development account on chain 31337 only.
//
// The invoice is read, refused if it holds a member name twice at any depth or a number that does not
// read back exactly (src/chain/strict-json.ts), checked as the vault reads it (every value
// encodable, so no unpaired surrogate), checked to be scannable by the leak scanner, and sent to the
// vault as the JSON of that checked invoice. Every container answer is
// read as JSON, refused if verifyctl's JSON reader refuses it, and checked before the run goes on.
// Each policy is set and then read back with show-policy and compared field by field with the
// policy set; an answer to set-policy that is lost or unusable is never read as "nothing was
// written": the read-back decides, and the stop names what it found. A provider's acknowledgement
// must be the policy set, field by field; the bank's must name exactly the policy file bankctl
// writes. The buyer's answer is checked for its full shape (src/buyer/outcome.ts) before any field
// is used. Before settleOrder is sent, the bundle and the manifest must pass verifyctl's Stages 1
// and 2 (src/chain/run-checks.ts), and the winner, the fee, the created order, an audit bundle with
// no invoice value and calldata with no needle are checked; after it, the read-back checks and
// verifyctl's Stage 3 on the settlement transaction run. The settlement transaction's hash is printed
// on stdout as soon as it is signed, before it is broadcast, so it is printed whatever happens
// afterwards. Before anything is written to a container or the chain, the relayer key is loaded and a
// staging directory is made under --out, so a bad key or an --out that cannot hold the run files sends
// nothing; once the order is created, and before settleOrder is sent, the run directory
// <scenario>-<orderId> must be free. The run files are written only when every check passes, into the
// staging directory, read back, and published by renaming it to the run directory (outputs.ts); a run
// that stops removes its empty staging directory, and a failed flush is reported as such, exit 1. An error is reported as `run-order <scenario>: <step>:
// <reason>`, where the reason never quotes a container's output, the invoice, an RPC answer or an
// argument. An unknown option, a second positional argument or an --rpc that is not an http or
// https URL exits 2 with the usage line.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalValue, invoiceFields, MATCH, MISMATCH, type FieldName, type Invoice } from '@euthyna/shared';
import type { Abi, Hex } from 'viem';
import { CheckFailure } from '../src/buyer/checks.ts';
import { OutcomeShapeError, parseBuyerOutcome } from '../src/buyer/outcome.ts';
import type { ProviderName } from '../src/buyer/flow.ts';
import { InvalidArtifact, loadArtifact, relayerKey } from '../src/chain/contracts.ts';
import { fieldNameNeedles, invoiceValueNeedles, saltNeedles, unscannableLeaves, VERDICT_NEEDLES } from '../src/chain/leak.ts';
import { loadManifest, type Manifest } from '../src/chain/manifest.ts';
import { discardStage, nameRun, publishRun, stageRun, type Stage } from '../src/chain/outputs.ts';
import { postSettleChecks, preSettleChecks } from '../src/chain/run-checks.ts';
import { parseStrictJson, StrictJsonError } from '../src/chain/strict-json.ts';
import { readsAsVerifyctl } from '../src/chain/verifier.ts';
import { ChainBehindResult, decodeSettleCalldata, readBack, settle, vaultInterface } from '../src/chain/settle.ts';
import { parseInvoice } from '../src/vault/orders.ts';

const ALLOWED: FieldName[] = ['vendor_id', 'payee_account_ref'];
const BANK_POLICY = { allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 };
/** The bank policy file bankctl writes in the vault-release container (DATA_DIR=/data, docker/Dockerfile). */
const BANK_POLICY_FILE = '/data/vault/bank-policy.json';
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
const USAGE = 'usage: run-order.ts <order1|order2|order3|order4|order5|all> --deployment DIR [--rpc http(s)://...]... [--contracts-out DIR] [--invoice PATH] [--out DIR]';
/** Exits 2 with the usage line; the arguments given are never printed. */
function usage(): never {
  console.error(USAGE);
  process.exit(2);
}
let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      rpc: { type: 'string', multiple: true, default: ['http://127.0.0.1:8545'] },
      deployment: { type: 'string' },
      'contracts-out': { type: 'string', default: resolve(root, 'contracts/out') },
      invoice: { type: 'string' },
      out: { type: 'string', default: resolve(import.meta.dirname, '../out') },
    },
  });
} catch {
  usage();
}
const { values, positionals } = parsed;
const requested = positionals[0];
if (!requested || (requested !== 'all' && !ORDER.includes(requested)) || positionals.length !== 1 || values.deployment === undefined ||
    values.rpc.length > 3 || !values.rpc.every(url => URL.canParse(url) && ['http:', 'https:'].includes(new URL(url).protocol))) usage();

/** A stop whose reason is safe to print: it names a step and a cause, never a value. */
class Stop extends Error {}

/** The reason printed for an error: a Stop's or a check's own message, otherwise only the error's kind. */
function reason(err: unknown): string {
  if (err instanceof Stop || err instanceof CheckFailure || err instanceof ChainBehindResult || err instanceof OutcomeShapeError || err instanceof InvalidArtifact) return err.message;
  return `failed (${err instanceof Error ? err.constructor.name : typeof err})`;
}

let step = 'start';
async function at<T>(s: string, body: () => T | Promise<T>): Promise<T> {
  step = s;
  return body();
}

/** Runs a node command in a service; its output is returned to the caller only, never printed. */
function run(cmd: string, args: string[], input?: string): string {
  try {
    return execFileSync(cmd, args, {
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

function compose(service: string, args: string[], input?: string): string {
  return run('docker', ['compose', 'exec', '-T', service, 'node', ...args], input);
}

function scan(orderId: Hex, text: string): string[] {
  const { hits } = answer(compose('vault-release', ['src/vault/bankctl.ts', 'scan', orderId], text));
  if (!Array.isArray(hits) || !hits.every((hit) => typeof hit === 'string')) throw new Stop('invalid scan result');
  return hits;
}

function holdings(orderId: Hex, provider: ProviderName) {
  const dump = compose(`provider-${provider}`, ['src/provider/providerctl.ts', 'deliveries', orderId]);
  const { deliveries, results } = answer(dump);
  if (!Array.isArray(deliveries) || !Number.isSafeInteger(results)) throw new Stop('invalid holdings');
  return { rows: deliveries.length, results, hits: scan(orderId, dump) };
}

/** A container's answer read as a JSON object; one that is empty, not one, or refused by verifyctl's reader stops the run without quoting it. */
function answer(text: string): Record<string, unknown> {
  if (text === '') throw new Stop('the answer is empty');
  let value: unknown;
  try {
    value = parseStrictJson(text);
  } catch (err) {
    if (!(err instanceof StrictJsonError) || err.kind === 'malformed') throw new Stop('the answer is not JSON');
    if (!readsAsVerifyctl(text)) throw new Stop('the answer is not JSON as verifyctl reads it');
    throw new Stop(err.kind === 'duplicate member' ? 'the answer holds a member name twice' : 'the answer holds a number that does not read back exactly');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Stop('the answer is not a JSON object');
  // The strict reader refuses a member held twice; verifyctl's reader is checked as well, so the run
  // never checks or saves a value verifyctl would read differently.
  if (!readsAsVerifyctl(text)) throw new Stop('the answer is not JSON as verifyctl reads it');
  return value as Record<string, unknown>;
}

function readInvoice(path: string): { text: string; invoice: Invoice } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Stop('the file cannot be read');
  }
  // Every member and every number is read as written (parseStrictJson): a member name held twice at
  // any depth, or a number whose text is not what it reads back as (an integer beyond 2^53, a
  // trailing zero, an exponent), would reach the vault as another value, and is refused.
  let raw: unknown;
  try {
    raw = parseStrictJson(text);
  } catch (err) {
    if (!(err instanceof StrictJsonError) || err.kind === 'malformed') throw new Stop('the file is not JSON');
    throw new Stop(err.kind === 'duplicate member' ? 'the file holds a member name twice' : 'the file holds a number that does not read back exactly');
  }
  let invoice: Invoice;
  try {
    invoice = parseInvoice(raw);
    for (const f of invoiceFields) canonicalValue(invoice, f);
  } catch {
    throw new Stop('the file is not a valid invoice');
  }
  const unscannable = unscannableLeaves(invoice);
  if (unscannable.length > 0) throw new Stop(`the invoice holds values too short to scan for: ${unscannable.join(', ')}`);
  return { text: JSON.stringify(invoice), invoice };
}

/** JSON with object keys sorted, for comparing an answer with what was set field by field. */
function sorted(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/**
 * Sets a policy, then reads it back with show-policy and compares every field with the policy set.
 * When the set-policy answer is lost or unusable, the read-back alone decides: a matching policy is
 * confirmed and the run goes on; anything else stops the run with the state the read-back found.
 * When the answer arrived, `ack` compares it, field by field, with what was set.
 */
function setPolicy(service: string, script: string, policy: object, ack: (answer: Record<string, unknown>) => boolean): void {
  let answered: Record<string, unknown> | undefined;
  let unusable: string | undefined;
  try {
    answered = answer(compose(service, [script, 'set-policy'], JSON.stringify(policy)));
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    unusable = err.message;
  }
  const lost = unusable === undefined ? '' : `the set-policy answer is unusable (${unusable}); `;
  let shown: unknown;
  try {
    const text = compose(service, [script, 'show-policy']);
    shown = text === 'null' ? null : answer(text);
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    throw new Stop(`${lost}the policy cannot be read back (${err.message}), so its state is unknown`);
  }
  if (shown === null) throw new Stop(`${lost}the policy read back is none`);
  if (sorted(shown) !== sorted(policy)) throw new Stop(`${lost}the policy read back is not the one set`);
  if (answered !== undefined && !ack(answered)) throw new Stop('the acknowledgement is not the policy set');
}

function failed(checks: Record<string, boolean>): string[] {
  return Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
}

async function runScenario(name: string): Promise<number> {
  const scenario = SCENARIOS[name]!;
  const manifest: Manifest = await at('manifest', () => loadManifest(join(values.deployment!, 'manifest.json')));
  // Every vault entry the run uses, the getters read back after the broadcast included, must equal
  // its pinned form in full (vaultInterface: types, tuple components, indexed flags, state
  // mutability), checked here before any container command or chain request.
  const vaultAbi: Abi = await at('contracts', () => vaultInterface(loadArtifact(values['contracts-out'], 'SettlementVault').abi));
  const { text: invoiceText, invoice } = await at('invoice', () => readInvoice(values.invoice ?? join(scenariosDir, scenario.invoice)));
  const key = await at('relayer key', () => relayerKey(manifest.chainId));
  let stage: Stage = await at('output directory', () => stageRun(resolve(values.out)));
  try {
    return await afterStaging(name, scenario, manifest, vaultAbi, invoiceText, invoice, key, stage, (s) => { stage = s; });
  } finally {
    discardStage(stage);
  }
}

async function afterStaging(name: string, scenario: Scenario, manifest: Manifest, vaultAbi: Abi, invoiceText: string, invoice: Invoice, key: Hex, staged: Stage, named: (s: Stage) => void): Promise<number> {

  // Scenario set-up inside the containers: each policy is set, read back and compared field by field.
  // providerctl acknowledges with the policy it stored; bankctl with the one path it wrote.
  for (const provider of ['alpha', 'beta'] as const) {
    const policy = scenario[provider];
    await at(`provider-${provider} set-policy`, () =>
      setPolicy(`provider-${provider}`, 'src/provider/providerctl.ts', policy, (a) => sorted(a) === sorted(policy)),
    );
  }
  await at('bank set-policy', () =>
    setPolicy('vault-release', 'src/vault/bankctl.ts', BANK_POLICY, (a) => sorted(a) === sorted({ policyFile: BANK_POLICY_FILE })),
  );
  const orderId = await at('create-order', () => {
    const id = answer(compose('vault-release', ['src/vault/bankctl.ts', 'create-order'], invoiceText)).orderId;
    if (typeof id !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(id)) throw new Stop('the answer names no order');
    return id as Hex;
  });
  const dir = join(resolve(values.out), `${name}-${orderId}`);
  const stage = await at('output directory', () => nameRun(staged, dir));
  named(stage);

  // The buyer's side runs where the buyer key lives.
  const outcome = await at('buyer run-order', () => parseBuyerOutcome(answer(compose('buyer-agent', ['src/buyer/buyer.ts', 'run-order', orderId, '--keep-responses', ...(scenario.firstRequest ? ['--first-request', scenario.firstRequest.join(',')] : [])]))));
  function inspectHoldings() {
    if (!scan(orderId, canonicalValue(invoice, 'vendor_id')).includes('value of vendor_id')) throw new Stop('scan missed the control value');
    if (!Array.isArray(outcome.responses) || outcome.responses.length === 0) throw new Stop('missing buyer responses');
    const store = run('docker', ['compose', 'exec', '-T', 'buyer-agent', 'sh', '-ec', 'cat /data/buyer/*']);
    if (!store) throw new Stop('empty buyer store');
    const logs = run('docker', ['compose', 'logs', '--no-color', 'buyer-agent']);
    const buyerHoldsNoValue = scan(orderId, [JSON.stringify(outcome), store, logs].join('\n')).length === 0;
    const raw = compose('vault-release', ['src/vault/bankctl.ts', 'show-reservation', orderId]);
    const reservation = raw === 'null' ? null : answer(raw);
    return { reservation, buyerHoldsNoValue, alpha: holdings(orderId, 'alpha'), beta: holdings(orderId, 'beta') };
  }

  if (scenario.expect === 'NO_ELIGIBLE_PROVIDER') {
    const held = await at('holdings', inspectHoldings);
    const checks = {
      halted: outcome.outcome === 'NO_ELIGIBLE_PROVIDER',
      nothingSent: outcome.outcome === 'NO_ELIGIBLE_PROVIDER' && Number.isSafeInteger(outcome.outboundBefore) && outcome.outboundBefore === outcome.outboundAfter,
      noReservation: held.reservation === null,
      noDelivery: [held.alpha, held.beta].every((p) => p.rows === 0 && p.results === 0 && p.hits.length === 0),
      buyerHoldsNoValue: held.buyerHoldsNoValue,
    };
    const ok = failed(checks).length === 0;
    console.log(JSON.stringify({ scenario: name, orderId, outcome: outcome.outcome, transaction: 'absence asserted by runner; not read from the chain', checks, ok }));
    return ok ? 0 : 1;
  }
  if (outcome.outcome !== 'SETTLEABLE') throw new Stop('expected a settleable outcome');
  const expect = scenario.expect;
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
  const pre = await at('pre-settle checks', async () => {
    const p = await preSettleChecks({ manifest, bundle, createdOrderId: orderId, expect, invoice, vaultAbi, calldataNeedles: needles });
    const bad = failed(p.checks);
    if (bad.length > 0 || p.expectation === undefined || p.calldata === undefined) throw new Stop(`failed: ${bad.join(', ')}`);
    return { expectation: p.expectation, calldata: p.calldata, checks: p.checks, winner: expect.winner };
  });

  const held = await at('holdings', inspectHoldings);
  const winner = held[expect.winner];
  const loser = held[expect.winner === 'alpha' ? 'beta' : 'alpha'];
  const permitted = ALLOWED.flatMap((f) => [`value of ${f}`, `value salt of ${f}`]).sort();
  const names = held.reservation?.names;
  const bundleText = JSON.stringify(bundle);
  const extra = {
    verdict: o.result.verdictCode === expect.verdict,
    bankStatus: outcome.bankStatus === expect.bankStatus,
    refusal: scenario.firstRequest === undefined ? outcome.refusal === undefined :
      outcome.refusal?.status === 403 && outcome.refusal.code === 'FIELD_NOT_PERMITTED' &&
      Number.isSafeInteger(outcome.refusal.outboundBefore) && outcome.refusal.outboundAfter === outcome.refusal.outboundBefore,
    reservedForAllowedFields: held.reservation?.state === 'DELIVERED' && Array.isArray(names) && [...names].sort().join() === [...ALLOWED].sort().join(),
    buyerHoldsNoValue: held.buyerHoldsNoValue,
    winnerHoldsOneDeliveryOfTwoFields: winner.rows === 1 && winner.results === 1 && winner.hits.join() === permitted.join(),
    loserHoldsNothing: loser.rows === 0 && loser.results === 0 && loser.hits.length === 0,
    bundleHoldsNoValueOrValueSalt: scan(orderId, bundleText).length === 0,
    bundleHoldsMetadataSalts: [o.mandate.mandatePolicySalt, o.alpha.quoteFieldsSalt, o.beta.quoteFieldsSalt, o.result.resultOutcomeSalt].every((salt) => /^0x[0-9a-f]{64}$/i.test(salt)),
    calldataHoldsNoValueOrSalt: scan(orderId, pre.calldata + '\n' + JSON.stringify(decodeSettleCalldata(vaultAbi, pre.calldata))).length === 0,
  };
  if (failed(extra).length) throw new Stop(`failed: ${failed(extra).join(', ')}`);

  // The relayer settles and reads back; the read-back is bound to the signed records.
  const settlement = await at('settle', () =>
    settle({ rpcUrl: values.rpc, manifest, vaultAbi, relayerKey: key, bundle, onSigned: (txHash) => console.log(JSON.stringify({ scenario: name, orderId, settlementTx: txHash })) }),
  );
  const facts = await at('read back', () => readBack({ rpcUrl: values.rpc, manifest, vaultAbi, bundle, txHash: settlement.txHash }));
  const post = await at('post-settle checks', () =>
    postSettleChecks({ rpcUrl: values.rpc, manifest, bundle, settlement, facts, expectation: pre.expectation, calldata: pre.calldata, createdOrderId: orderId }),
  );
  const checks = { ...pre.checks, ...extra, ...post };
  const ok = failed(checks).length === 0;

  let flushed = true;
  if (ok) {
    const decoded = decodeSettleCalldata(vaultAbi, settlement.calldata);
    const asJson = (v: unknown) => `${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)}\n`;
    // Each file read back must parse as JSON, and the settlement facts must name this transaction.
    const readsBack = (file: string, text: string): boolean => {
      try {
        const v = parseStrictJson(text) as { txHash?: unknown };
        return file !== 'settlement.json' || v.txHash === settlement.txHash;
      } catch {
        return false;
      }
    };
    ({ flushed } = await at('save run files', () =>
      publishRun(
        stage,
        {
          'AuditBundle.json': asJson(bundle),
          'calldata.json': asJson({ to: manifest.settlementVault, calldata: settlement.calldata, decoded }),
          'settlement.json': asJson({ scenario: name, chainId: manifest.chainId, txHash: settlement.txHash, blockNumber: settlement.blockNumber, winner: pre.winner, bankStatus: outcome.bankStatus, ...facts, checks }),
        },
        readsBack,
      ),
    ));
  }
  console.log(
    JSON.stringify({
      scenario: name,
      orderId,
      winner: pre.winner,
      fee: facts.transfer.value.toString(),
      payout: facts.transfer.to,
      txHash: settlement.txHash,
      anchoredEvidence: facts.anchoredEvidence,
      recomputedEvidence: facts.recomputedEvidence,
      verdict: o.result.verdictCode,
      bankStatus: outcome.bankStatus,
      checks,
      ...(ok ? { saved: dir, flushed } : { failed: failed(checks) }),
      ok,
    }),
  );
  if (ok && !flushed) console.error(`run-order ${name}: save run files: the run files are published; a directory flush failed, so they may not survive a crash`);
  return ok && flushed ? 0 : 1;
}

function startedAt(): string {
  const ids = run('docker', ['compose', 'ps', '-q', 'vault-release', 'buyer-agent', 'provider-alpha', 'provider-beta']).split('\n');
  if (ids.length !== 4 || new Set(ids).size !== 4 || ids.some((id) => !/^[a-f0-9]{12,64}$/.test(id))) throw new Stop('expected four running services');
  const times = run('docker', ['inspect', '-f', '{{.Id}} {{.State.StartedAt}}', ...ids]).split('\n').sort();
  if (times.length !== 4 || times.some((line) => !/^[a-f0-9]{64} \d{4}-/.test(line))) throw new Stop('missing container start time');
  return times.join('\n');
}

let current = requested;
try {
  const before = requested === 'all' ? startedAt() : undefined;
  for (const name of requested === 'all' ? ORDER : [requested]) {
    current = name;
    try {
      if (await runScenario(name) !== 0) process.exitCode = 1;
    } catch (err) {
      if (requested !== 'all') throw err;
      process.exitCode = 1;
      console.log(JSON.stringify({ scenario: name, ok: false, step, error: reason(err) }));
    }
  }
  if (before !== undefined) {
    const noRestartBetweenScenarios = before === startedAt();
    const report = run('sh', ['docker/check-isolation.sh']);
    const isolationCheck = report.split('\n').at(-1) === 'isolation check: all passed';
    console.log(JSON.stringify({ noRestartBetweenScenarios, isolationCheck }));
    if (!noRestartBetweenScenarios || !isolationCheck) process.exitCode = 1;
  }
} catch (err) {
  console.error(`run-order ${current}: ${step}: ${reason(err)}`);
  process.exitCode = 1;
}
