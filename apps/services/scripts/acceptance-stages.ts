import { parseStrictJson } from '../src/chain/strict-json.ts';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { writeFileAtomic } from '../src/files.ts';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { imageFor, keyIsolationLine, storeIsolationLine, type RequiredPart } from './acceptance-parts.ts';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { departures, EXPECTED, runMode, runnerSettled, type OutageInput, type OutageResult } from './outage.ts';
import { startRpcSwitch } from './rpc-switch.ts';

const servicesDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(servicesDir, '..', '..');

export const { values } = parseArgs({
  options: {
    partial: { type: 'boolean', default: false },
    stages: { type: 'string', default: 'foundry,services,containers,outage' },
    out: { type: 'string', default: join(servicesDir, 'out', 'acceptance') },
  },
});
export const stages = new Set(values.stages.split(','));
const fullStages = ['foundry', 'services', 'containers', 'outage'];
if ([...stages].some(stage => !fullStages.includes(stage))) throw new Error('unknown acceptance stage');
if (stages.has('outage') && !stages.has('containers')) throw new Error('the outage stage needs the containers stage');
if (stages.size < fullStages.length && !values.partial) {
  console.error('use --partial with a stage subset');
  process.exit(1);
}
export const outDir = resolve(values.out);
const contractsDir = resolve(process.env.CONTRACTS_DIR ?? join(repoRoot, 'contracts'));
const verifyctl = resolve(process.env.VERIFYCTL ?? join(repoRoot, 'packages', 'verifier', 'bin', 'verifyctl.js'));
const project = process.env.COMPOSE_PROJECT_NAME ?? `acceptance-${randomUUID()}`;
const image = process.env.EUTHYNA_IMAGE ?? imageFor(project);
if (project === 'euthyna') throw new Error('the acceptance suite does not run under the compose project `euthyna`');

export const CASES = [
  'T1', 'T2', 'T3', 'T4', 'T5a', 'T5b', 'T5c', 'T5d-i', 'T5d-ii', 'T5e', 'T6',
  'T7a-i', 'T7a-ii', 'T7a-iii', 'T7b', 'T7c', 'T8a', 'T8b', 'T8c', 'T8d', 'T9a',
  'T10a', 'T10b', 'T10c', 'T10d', 'T10e',
  'E12-runner', 'E12-failover', 'E12-unconfirmed', 'E12-cached',
] as const;
type Case = (typeof CASES)[number];

import { coverageGaps } from './coverage-gaps.ts';

/** Parts of a case the suite does not check, because the services produce no such record. */
export const NOT_COVERED: Partial<Record<Case, string>> = {
  T3: coverageGaps.get('T3')!,
  T4: 'no buyer-signed NO_ELIGIBLE_PROVIDER record: the decision is the runner outcome and its rationale',
};

interface Part { readonly case: Case; readonly part: string; readonly ok: boolean; readonly detail?: string }
const parts: Part[] = [];
const record = (c: Case, part: string, ok: boolean, detail?: string) => parts.push({ case: c, part, ok, ...(detail ? { detail } : {}) });

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? repoRoot, env: opts.env ?? process.env, input: opts.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

// ---------------------------------------------------------------------------------------------
// Foundry

const FOUNDRY: Partial<Record<Case, string>> = {
  T5a: 'testFeeMismatch',
  T5b: 'testRecipientMismatch',
  T5c: 'testOrderBindingMismatch',
  'T5d-ii': 'testQuoteExpired',
  T5e: 'testMandateExpired',
  T6: 'testOrderAlreadySettled',
};

function foundryStage() {
  const r = run('forge', ['test'], { cwd: contractsDir });
  record('T6', 'contract test command', r.status === 0, `contract tests exited ${r.status}`);
  const results = new Map<string, boolean>();
  for (const m of r.stdout.matchAll(/\[(PASS|FAIL)[^\]]*\]\s+(test\w+)\(/g)) results.set(m[2]!, m[1] === 'PASS');
  for (const [c, name] of Object.entries(FOUNDRY) as [Case, string][]) {
    const ok = results.get(name);
    record(c, `forge ${name}`, ok === true, ok === undefined ? 'not run' : undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Service tests

const SERVICE_TESTS: Partial<Record<Case, string[]>> = {
  T3: ['Order #2: a first request for customer_name is refused with no effect, the second request on the same order settles to beta'],
  T4: ['no compliant quote: no release is attempted and nothing is delivered'],
  T5a: ['T5a: a result signed with invoicedFee 4500000 against an agreed 4000000 reverts FeeMismatch'],
  T5b: ['T5b: a result naming the unselected provider\'s payout address, then an outside address, reverts RecipientMismatch both times'],
  T5c: ['T5c: beta\'s genuine result from settled order A placed in order B\'s envelope reverts OrderBindingMismatch'],
  'T5d-i': [
    'a first request after quote expiry: 403 QUOTE_EXPIRED, no effect',
    'QUOTE_EXPIRED: acceptedAt after quoteExpiry on a fresh request, while the service clock is before quoteExpiry',
    'TIMESTAMP_ORDER: an acceptance signed before the quote',
  ],
  'T5d-ii': ['T5d-ii: a receipt with authorizedAt after quoteExpiry, then an acceptance with acceptedAt after quoteExpiry, each revert QuoteExpired'],
  T5e: ['T5e: a valid envelope submitted one second after mandate expiry reverts MandateExpired'],
  T6: ['T6: resubmitting a settled envelope reverts OrderAlreadySettled and beta is paid 4000000 once'],
  T8c: ['8c: the /deliver payload holds the two permitted values and salts and none of the other seven'],
  T9a: [
    'T9a case 1: after quote expiry, overlapping retries fetch the stored ack, one check, settled once',
    'T9a case 2: after mandate expiry the identical retry still returns the evidence and sends no value',
    'T9a case 3: two overlapping first requests make one reservation and one stored delivery, same bytes',
  ],
  T10a: ['T10a: two competing acceptances on an order both quotes comply with: one reservation, one 409, one provider holds fields, one payment settles'],
  T10b: [
    'a forged request signature: 401 BAD_SIGNATURE, no reservation, nothing sent',
    'a request naming a different acceptance: 403 BINDING_MISMATCH, no effect',
  ],
  T10c: [
    'a quote from a signer that is not a pinned provider: 403 BINDING_MISMATCH, no effect',
    'a wrong payout address: 403 RECIPIENT_MISMATCH for the other provider\'s address and for an outside one',
  ],
  T10d: ['a delivery address in the body is never contacted'],
  T10e: [
    'a forbidden field with its own allowlist in the body: 403 FIELD_NOT_PERMITTED, no effect',
    'a field-name opening that does not match the signed request: 403 OPENING_MISMATCH, no effect',
    'a second bank-signed mandate for the same order: 403 UNKNOWN_MANDATE, no effect',
  ],
};

let serviceTotals = '';

function servicesStage() {
  const r = run(process.execPath, ['--test', '--test-concurrency=3', '--test-reporter=tap', 'test/**/*.test.ts'], {
    cwd: servicesDir,
    env: { ...process.env, CONTRACTS_OUT: join(contractsDir, 'out') },
  });
  const results = new Map<string, boolean>();
  for (const m of r.stdout.matchAll(/^\s*(not ok|ok) \d+ - (.+?)(?: # .*)?$/gm)) {
    const name = m[2]!.replace(/\\#/g, '#').replace(/\\\\/g, '\\');
    results.set(name, (results.get(name) ?? true) && m[1] === 'ok' && !/ # (SKIP|TODO)\b/i.test(m[0]));
  }
  const total = (key: string) => r.stdout.match(new RegExp(`^# ${key} (\\d+)$`, 'm'))?.[1] ?? '?';
  record('T9a', 'service test command', r.status === 0 && Number(total('tests')) > 0 && total('pass') === total('tests'), `service tests exited ${r.status}`);
  serviceTotals = `tests ${total('tests')}, pass ${total('pass')}, fail ${total('fail')}`;
  for (const [c, names] of Object.entries(SERVICE_TESTS) as [Case, string[]][]) {
    for (const name of names) {
      const ok = results.get(name);
      record(c, `test "${name}"`, ok === true, ok === undefined ? 'not run' : undefined);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Containers

interface Stage { status: string; failures: { code: string; subject?: string }[] }
interface Report { stage1: Stage; stage2: Stage; stage3: Stage }

/** PASS; FAIL with each named failure, written CODE or CODE@subject; or ANY, which records the stage without asserting it. */
type Expect = 'PASS' | 'ANY' | { fail: string[] };

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });
}

async function startAnvil(): Promise<{ rpc: string; proc: ChildProcess }> {
  const port = await freePort();
  // One block a second, so the chain's time follows the clock as a public chain's does: the relayer
  // sends a result only once the latest block has reached its completedAt.
  const proc = spawn('anvil', ['--port', String(port), '--silent', '--block-time', '1'], { stdio: 'ignore' });
  const rpc = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (res.ok && (parseStrictJson(await res.text()) as { result?: unknown }).result === '0x7a69') break;
    } catch {}
    if (i >= 100) { proc.kill(); throw new Error('local chain did not start'); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { rpc, proc };
}

function verify(deployment: string, rpc: string, bundlePath: string, txHash: string): Report {
  const r = run(process.execPath, [verifyctl, 'verify', '--manifest', join(deployment, 'manifest.json'), '--bundle', bundlePath, '--rpc', rpc, '--tx', txHash]);
  try {
    const report = parseStrictJson(r.stdout) as Report;
    const stages = [report.stage1, report.stage2, report.stage3];
    if (stages.some((s) => !['PASS', 'FAIL'].includes(s.status) || !Array.isArray(s.failures))) throw new Error();
    if (r.status !== (stages.every((s) => s.status === 'PASS') ? 0 : 1)) throw new Error();
    return report;
  } catch {
    throw new Error('verification command returned an invalid report or exit status');
  }
}

/** Records one part per stage: PASS, or FAIL with each named code among the stage's failures. */
export function verificationParts(c: Case, label: string, report: Report, expected: [Expect, Expect, Expect]): Part[] {
  return (['stage1', 'stage2', 'stage3'] as const).map((key, i) => {
    const want = expected[i]!;
    const got = report[key];
    const count = got.failures.length;
    const named = (want: string) => got.failures.some((f) => (f.code === want || (f.subject !== undefined && [f.code, f.subject].join(f.subject.includes('.') ? ' at ' : '@') === want)));
    const prefix = label + ' Stage ' + (i + 1);
    if (want === 'ANY') return { case: c, part: prefix + ' (not asserted)', ok: true };
    if (want === 'PASS') {
      const ok = got.status === 'PASS' && count === 0;
      return { case: c, part: prefix + ' PASS', ok, ...(ok ? {} : { detail: 'unexpected verification result' }) };
    }
    const ok = got.status === 'FAIL' && want.fail.every(named);
    return { case: c, part: prefix + ' FAIL with ' + want.fail.join(', '), ok, ...(ok ? {} : { detail: 'expected failure code missing' }) };
  });
}

function expectStages(c: Case, label: string, report: Report, expected: [Expect, Expect, Expect]) {
  parts.push(...verificationParts(c, label, report, expected));
}

interface Scenario {
  scenario: string;
  ok: boolean;
  winner?: string;
  fee?: string;
  verdict?: number;
  bankStatus?: string;
  outcome?: string;
  transaction?: string;
  txHash?: string;
  saved?: string;
  checks?: Record<string, boolean>;
}

export function cleanStack(docker: (args: string[]) => { status: number; stdout: string }, ownedImage?: string) {
  const list = docker(['compose', 'ps', '-aq']);
  if (list.status !== 0) throw new Error('container enumeration failed');
  const ids = list.stdout.trim().split(/\s+/).filter(Boolean);
  if (ids.length && docker(['rm', '-fv', ...ids]).status !== 0) throw new Error('container cleanup failed');
  if (docker(['compose', 'down', '-v']).status !== 0) throw new Error('volume cleanup failed');
  if (ownedImage) {
    const found = docker(['image', 'ls', '-q', ownedImage]);
    if (found.status !== 0) throw new Error('image enumeration failed');
    if (found.stdout.trim() && docker(['image', 'rm', ownedImage]).status !== 0) throw new Error('image cleanup failed');
  }
}

async function containersStage() {
  const env: NodeJS.ProcessEnv = { ...process.env, COMPOSE_PROJECT_NAME: project, EUTHYNA_IMAGE: image };
  delete env.COMPOSE_FILE;
  const existing = run('docker', ['compose', 'ps', '-aq'], { env });
  if (existing.status !== 0 || existing.stdout.trim()) throw new Error('acceptance needs an unused compose project');
  let ownedImage: string | undefined;
  const anvil = await startAnvil();
  try {
    mkdirSync(outDir, { recursive: true });
    const publicationRoot = mkdtempSync(join(outDir, 'deployment-'));
    const deploy = run(process.execPath, ['scripts/deploy-local.ts', '--rpc', anvil.rpc, '--out-root', publicationRoot, '--contracts-out', join(contractsDir, 'out')], { cwd: servicesDir });
    const deployment = deploy.stdout.trimEnd();
    if (deploy.status !== 0 || !isAbsolute(deployment) || /[\r\n]/.test(deployment)) throw new Error('local deployment failed');
    env.EUTHYNA_DEPLOYMENT_DIR = deployment;
    copyFileSync(join(deployment, 'manifest.json'), join(outDir, 'deployment-manifest.anvil.json'));
    const prior = run('docker', ['image', 'ls', '-q', image], { env });
    if (prior.status !== 0) throw new Error('image enumeration failed');
    if (!prior.stdout.trim()) ownedImage = image;
    for (const args of [['build', '-q'], ['up', '-d', '--wait']]) {
      const r = run('docker', ['compose', ...args], { env });
      if (r.status !== 0) throw new Error(`docker compose ${args.join(' ')} exited ${r.status}`);
    }

    const orders = run(process.execPath, ['scripts/run-order.ts', 'all', '--deployment', deployment, '--rpc', anvil.rpc, '--contracts-out', join(contractsDir, 'out'), '--out', outDir], { cwd: servicesDir, env });
    const restart = orders.stdout.split('\n').find((line) => line.startsWith('{"noRestartBetweenScenarios"'));
    const end = restart ? parseStrictJson(restart) as { noRestartBetweenScenarios?: boolean; isolationCheck?: boolean } | null : null;
    record('T1', 'all five scenarios finish on the same containers', orders.status === 0 && end?.noRestartBetweenScenarios === true && end?.isolationCheck === true);
    const byName = new Map<string, Scenario>();
    for (const line of orders.stdout.split('\n')) {
      if (!line.startsWith('{"scenario"')) continue;
      const s = parseStrictJson(line) as Scenario;
      byName.set(s.scenario, s);
    }
    const scenario = (name: string) => byName.get(name) ?? ({ scenario: name, ok: false } as Scenario);
    const check = (s: Scenario, key: string) => s.checks?.[key] === true;

    const o1 = scenario('order1'), o2 = scenario('order2'), o3 = scenario('order3'), o4 = scenario('order4'), o5 = scenario('order5');
    record('T1', 'Order #1 settles to beta at 4000000, every runner check', o1.ok && o1.winner === 'beta' && o1.fee === '4000000');
    record('T1', 'Order #4 settles to alpha at 3000000, every runner check', o4.ok && o4.winner === 'alpha' && o4.fee === '3000000');
    record('T2', 'Order #5: MISMATCH, HOLD_FOR_MANUAL_CALLBACK, 4000000 paid to beta, every runner check',
      o5.ok && o5.verdict === 2 && o5.bankStatus === 'HOLD_FOR_MANUAL_CALLBACK' && o5.fee === '4000000' && o5.winner === 'beta');
    record('T3', 'Order #2: first request 403 FIELD_NOT_PERMITTED with no outbound request, second request settles 4000000 to beta',
      o2.ok && check(o2, 'refusal') && check(o2, 'reservedForAllowedFields') && o2.winner === 'beta' && o2.fee === '4000000');
    record('T4', 'Order #3: NO_ELIGIBLE_PROVIDER, nothing sent, no reservation, no delivery; transaction absence asserted by runner, not read from the chain',
      o3.ok && o3.outcome === 'NO_ELIGIBLE_PROVIDER' && o3.transaction === 'absence asserted by runner; not read from the chain' && ['halted', 'nothingSent', 'noReservation', 'noDelivery'].every((k) => check(o3, k)));
    for (const s of [o1, o4]) {
      record('T8b', `${s.scenario}: buyer holds no value or value salt; winner one delivery of two fields; loser nothing`,
        ['buyerHoldsNoValue', 'winnerHoldsOneDeliveryOfTwoFields', 'loserHoldsNothing'].every((k) => check(s, k)));
      record('T8c', `${s.scenario}: calldata clean; bundle holds no value or value salt and holds the metadata salts`,
        ['calldataClean', 'bundleHoldsNoValueOrValueSalt', 'bundleHoldsMetadataSalts'].every((k) => check(s, k)));
    }

    const iso = run('sh', ['docker/check-isolation.sh'], { env });
    record('T8d', 'isolation command succeeds', iso.status === 0 && iso.stdout.trimEnd().endsWith('isolation check: all passed'));
    writeFileAtomic(join(outDir, 'check-isolation.txt'), iso.stdout);
    const lines = iso.stdout.split('\n');
    // Each case reads only its own lines, so a failure on one line does not fail the other case.
    const expectLines = (c: Case, part: string, matches: (line: string) => boolean, count: number) => {
      const own = lines.filter((l) => matches(l.replace(/^(PASS|FAIL) {2}/, '')));
      const bad = own.filter((l) => !l.startsWith('PASS'));
      record(c, part, own.length === count && bad.length === 0, (bad.length ? 'failed isolation check' : '') || (own.length === count ? undefined : `${own.length} of ${count} lines`));
    };
    expectLines('T8a', 'vault-release opens its own store; buyer-agent opening /data/vault/vault.sqlite fails with EACCES',
      storeIsolationLine, 2);
    expectLines('T8d', 'each container holds only its own key name, no mounted secret file, no deployer or relayer key, no test clock offset',
      keyIsolationLine, 16);

    const bundleOf = (s: Scenario) => join(s.saved ?? '', 'AuditBundle.json');
    const pass3: [Expect, Expect, Expect] = ['PASS', 'PASS', 'PASS'];
    if (o1.txHash) expectStages('T1', 'verifyctl Order #1', verify(deployment, anvil.rpc, bundleOf(o1), o1.txHash), pass3);
    else record('T1', 'verifyctl Order #1', false, 'no settlement');
    if (o4.txHash) expectStages('T1', 'verifyctl Order #4', verify(deployment, anvil.rpc, bundleOf(o4), o4.txHash), pass3);
    else record('T1', 'verifyctl Order #4', false, 'no settlement');
    if (o5.txHash) {
      expectStages('T2', 'verifyctl Order #5', verify(deployment, anvil.rpc, bundleOf(o5), o5.txHash), pass3);
      const result = (parseStrictJson(readFileSync(bundleOf(o5), 'utf8')) as { records: { result: { message: { checkCompleted: unknown } } } }).records.result.message;
      record('T2', 'Order #5 result has checkCompleted = true', result.checkCompleted === true);
    } else record('T2', 'verifyctl Order #5', false, 'no settlement');
    if (o2.txHash) expectStages('T3', 'verifyctl Order #2', verify(deployment, anvil.rpc, bundleOf(o2), o2.txHash), pass3);
    else record('T3', 'verifyctl Order #2', false, 'no settlement');

    if (o1.txHash && o1.saved) t7(deployment, anvil.rpc, o1, env);
    else for (const c of ['T7a-i', 'T7a-ii', 'T7a-iii', 'T7b'] as const) record(c, 'Order #1 bundle', false, 'no settlement');

    if (stages.has('outage')) await outage(anvil.rpc, env, [o1, o4]);

    // Last: the rogue world's clock moves the chain's time forward.
    const rogueDir = join(outDir, 'rogue-authority');
    const rogue = run(process.execPath, ['test/rogue-authority.ts', '--rpc', anvil.rpc, '--out', rogueDir], { cwd: servicesDir, env: { ...process.env, CONTRACTS_OUT: join(contractsDir, 'out') } });
    if (rogue.status !== 0) record('T7c', 'rogue order settles on its own vault', false, `command exited ${rogue.status}`);
    else {
      const s = parseStrictJson(readFileSync(join(rogueDir, 'rogue-authority-settlement.json'), 'utf8')) as { txHash: string };
      expectStages('T7c', 'verifyctl rogue-authority-bundle.json', verify(deployment, anvil.rpc, join(rogueDir, 'rogue-authority-bundle.json'), s.txHash),
        [{ fail: ['UNTRUSTED_AUTHORITY@mandate'] }, 'ANY', { fail: ['WRONG_VAULT'] }]);
    }
  } finally {
    anvil.proc.kill();
    cleanStack(args => run('docker', args, { env }), ownedImage);
  }
}

type Bundle = {
  records: Record<string, { message: Record<string, unknown>; signature: string }>;
  openings: { beta: { requiredNames: string[] }; result: { verdictCode: number; resultOutcomeSalt: string } };
};

function t7(deployment: string, rpc: string, o1: Scenario, env: NodeJS.ProcessEnv) {
  const original = readFileSync(join(o1.saved!, 'AuditBundle.json'), 'utf8');
  const tamperDir = join(outDir, 't7a');
  mkdirSync(tamperDir, { recursive: true });
  const edited = (name: string, edit: (b: Bundle) => void) => {
    const b = parseStrictJson(original) as Bundle;
    edit(b);
    const path = join(tamperDir, `${name}.json`);
    writeFileAtomic(path, `${JSON.stringify(b, null, 2)}\n`);
    return path;
  };

  const i = edited('order1-verdict-opening-edited', (b) => {
    b.openings.result.verdictCode = b.openings.result.verdictCode === 1 ? 2 : 1;
  });
  expectStages('T7a-i', 'opened verdict edited', verify(deployment, rpc, i, o1.txHash!), ['PASS', { fail: ['OPENING_MISMATCH'] }, 'PASS']);

  const ii = edited('order1-released-name-edited', (b) => {
    b.openings.beta.requiredNames[1] = b.openings.beta.requiredNames[0]!;
  });
  expectStages('T7a-ii', 'opened released name edited', verify(deployment, rpc, ii, o1.txHash!), ['PASS', { fail: ['OPENING_MISMATCH'] }, 'PASS']);

  const iii = edited('order1-agreed-fee-edited', (b) => {
    b.records.acceptance!.message.agreedFee = String(BigInt(String(b.records.acceptance!.message.agreedFee)) + 1n);
  });
  expectStages('T7a-iii', 'signed agreedFee edited without re-signing', verify(deployment, rpc, iii, o1.txHash!),
    [{ fail: ['UNTRUSTED_AUTHORITY@acceptance'] }, { fail: ['FEE_MISMATCH at acceptance.agreedFee', 'LINK_MISMATCH at receipt.acceptanceHash'] }, { fail: ['ANCHOR_HASH_MISMATCH'] }]);

  const resigned = run('docker', ['compose', 'exec', '-T', 'provider-beta', 'node', 'src/provider/providerctl.ts', 'resign-tamper'], { env, input: original });
  if (resigned.status !== 0) {
    record('T7b', 'provider-beta re-signs the result', false, `command exited ${resigned.status}`);
    return;
  }
  const path = join(o1.saved!, 'order1-beta-resigned-tamper.json');
  const before = parseStrictJson(original) as Bundle;
  const after = parseStrictJson(resigned.stdout) as Bundle;
  writeFileAtomic(path, resigned.stdout);
  record('T7b', 'the verdict is rewritten with a fresh salt and a new result signature',
    after.openings.result.verdictCode !== before.openings.result.verdictCode &&
      after.openings.result.resultOutcomeSalt !== before.openings.result.resultOutcomeSalt &&
      after.records.result!.signature !== before.records.result!.signature);
  expectStages('T7b', 'verifyctl order1-beta-resigned-tamper.json', verify(deployment, rpc, path, o1.txHash!), ['PASS', 'PASS', { fail: ['ANCHOR_HASH_MISMATCH'] }]);
}

// ---------------------------------------------------------------------------------------------
// Outage modes

function runAsync(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ status: number; stdout: string; stderr: string }> {
  // Asynchronous, so the RPC switch in this process keeps answering while the child runs.
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', fail);
    p.on('close', (code) => ok({ status: code ?? 1, stdout, stderr }));
  });
}

/** `primary` are the containers stage's Orders #1 and #4: the outage modes verify those bundles. */
async function outage(rpc: string, env: NodeJS.ProcessEnv, primary: Scenario[]) {
  const dir = join(outDir, 'outage');
  mkdirSync(dir, { recursive: true });
  const sw = await startRpcSwitch(rpc);
  try {
    sw.set(1, 'down');
    sw.set(2, 'down');
    sw.set(3, 'up');
    const before = sw.view();
    const via = sw.urls.flatMap((u) => ['--rpc', u]);
    const runnerDir = join(dir, 'runner');
    for (const name of ['order1', 'order4']) {
      const r = await runAsync(process.execPath, ['scripts/run-order.ts', name, ...via, '--contracts-out', join(contractsDir, 'out'), '--out', runnerDir], { cwd: servicesDir, env });
      record('E12-runner', `${name} settles with RPC endpoints 1 and 2 down, run-order exits 0, every runner check`, runnerSettled(r), `exit ${r.status}`);
    }
    const after = sw.view();
    const d = after.map((e, i) => ({ tried: e.received - before[i]!.received, carried: e.forwarded - before[i]!.forwarded }));
    record('E12-runner', 'endpoints 1 and 2 were tried and carried nothing; endpoint 3 carried the calls',
      d[0]!.tried > 0 && d[0]!.carried === 0 && d[1]!.tried > 0 && d[1]!.carried === 0 && d[2]!.carried > 0, JSON.stringify(d));

    const settled = primary.filter((s) => s.ok && s.txHash && s.saved);
    if (settled.length !== primary.length) for (const c of ['E12-failover', 'E12-unconfirmed', 'E12-cached'] as const) record(c, 'Orders #1 and #4 settled', false, 'a settled order is missing');
    for (const s of settled) {
      const input: OutageInput = {
        verifyctl,
        manifest: join(repoRoot, 'deployment-manifest.anvil.json'),
        bundle: join(s.saved!, 'AuditBundle.json'),
        tx: s.txHash!,
        out: join(dir, s.scenario),
      };
      const results: OutageResult[] = [];
      for (const mode of ['failover', 'unconfirmed', 'cached'] as const) {
        const c = `E12-${mode}` as Case;
        let r: OutageResult;
        try {
          r = await runMode(sw, mode, input);
        } catch (err) {
          record(c, `${s.scenario}: verifyctl ran in mode ${mode}`, false, (err as Error).message);
          continue;
        }
        results.push(r);
        const off = departures(r);
        record(c, `${s.scenario}: verifyctl stages ${EXPECTED[mode].stages.join(', ')}, exit ${EXPECTED[mode].exitZero ? '0' : 'nonzero'}, endpoint use and status lines as the mode requires`, off.length === 0, off.join('; ') || undefined);
      }
      writeFileAtomic(join(dir, `${s.scenario}-outage.json`), `${JSON.stringify(results, null, 2)}\n`);
    }
  } finally {
    await sw.close();
  }
}

// ---------------------------------------------------------------------------------------------

export async function runStages() {
  if (stages.has('foundry')) foundryStage();
  if (stages.has('services')) servicesStage();
  if (stages.has('containers')) await containersStage();
  return { parts, serviceTotals };
}

const containerParts: Partial<Record<Case, string[]>> = {
  "T1": [
    "all five scenarios finish on the same containers",
    "Order #1 settles to beta at 4000000, every runner check",
    "Order #4 settles to alpha at 3000000, every runner check",
    "verifyctl Order #1 Stage 1 PASS",
    "verifyctl Order #1 Stage 2 PASS",
    "verifyctl Order #1 Stage 3 PASS",
    "verifyctl Order #4 Stage 1 PASS",
    "verifyctl Order #4 Stage 2 PASS",
    "verifyctl Order #4 Stage 3 PASS"
  ],
  "T2": [
    "Order #5: MISMATCH, HOLD_FOR_MANUAL_CALLBACK, 4000000 paid to beta, every runner check",
    "verifyctl Order #5 Stage 1 PASS",
    "verifyctl Order #5 Stage 2 PASS",
    "verifyctl Order #5 Stage 3 PASS",
    "Order #5 result has checkCompleted = true"
  ],
  "T3": [
    "Order #2: first request 403 FIELD_NOT_PERMITTED with no outbound request, second request settles 4000000 to beta",
    "verifyctl Order #2 Stage 1 PASS",
    "verifyctl Order #2 Stage 2 PASS",
    "verifyctl Order #2 Stage 3 PASS"
  ],
  "T4": [
    "Order #3: NO_ELIGIBLE_PROVIDER, nothing sent, no reservation, no delivery; transaction absence asserted by runner, not read from the chain"
  ],
  "T7a-i": [
    "opened verdict edited Stage 1 PASS",
    "opened verdict edited Stage 2 FAIL with OPENING_MISMATCH",
    "opened verdict edited Stage 3 PASS"
  ],
  "T7a-ii": [
    "opened released name edited Stage 1 PASS",
    "opened released name edited Stage 2 FAIL with OPENING_MISMATCH",
    "opened released name edited Stage 3 PASS"
  ],
  "T7a-iii": [
    "signed agreedFee edited without re-signing Stage 1 FAIL with UNTRUSTED_AUTHORITY@acceptance",
    "signed agreedFee edited without re-signing Stage 2 FAIL with FEE_MISMATCH at acceptance.agreedFee, LINK_MISMATCH at receipt.acceptanceHash",
    "signed agreedFee edited without re-signing Stage 3 FAIL with ANCHOR_HASH_MISMATCH"
  ],
  "T7b": [
    "the verdict is rewritten with a fresh salt and a new result signature",
    "verifyctl order1-beta-resigned-tamper.json Stage 1 PASS",
    "verifyctl order1-beta-resigned-tamper.json Stage 2 PASS",
    "verifyctl order1-beta-resigned-tamper.json Stage 3 FAIL with ANCHOR_HASH_MISMATCH"
  ],
  "T7c": [
    "verifyctl rogue-authority-bundle.json Stage 1 FAIL with UNTRUSTED_AUTHORITY@mandate",
    "verifyctl rogue-authority-bundle.json Stage 2 (not asserted)",
    "verifyctl rogue-authority-bundle.json Stage 3 FAIL with WRONG_VAULT"
  ],
  "T8a": [
    "vault-release opens its own store; buyer-agent opening /data/vault/vault.sqlite fails with EACCES"
  ],
  "T8b": [
    "order1: buyer holds no value or value salt; winner one delivery of two fields; loser nothing",
    "order4: buyer holds no value or value salt; winner one delivery of two fields; loser nothing"
  ],
  "T8c": [
    "order1: calldata clean; bundle holds no value or value salt and holds the metadata salts",
    "order4: calldata clean; bundle holds no value or value salt and holds the metadata salts"
  ],
  "T8d": [
    "isolation command succeeds",
    "each container holds only its own key name, no mounted secret file, no deployer or relayer key, no test clock offset"
  ]
};
const outageParts: Partial<Record<Case, string[]>> = {
  "E12-runner": [
    "order1 settles with RPC endpoints 1 and 2 down, run-order exits 0, every runner check",
    "order4 settles with RPC endpoints 1 and 2 down, run-order exits 0, every runner check",
    "endpoints 1 and 2 were tried and carried nothing; endpoint 3 carried the calls"
  ],
  "E12-failover": [
    "order1: verifyctl stages PASS, PASS, PASS, exit 0, endpoint use and status lines as the mode requires",
    "order4: verifyctl stages PASS, PASS, PASS, exit 0, endpoint use and status lines as the mode requires"
  ],
  "E12-unconfirmed": [
    "order1: verifyctl stages PASS, PASS, UNCONFIRMED, exit nonzero, endpoint use and status lines as the mode requires",
    "order4: verifyctl stages PASS, PASS, UNCONFIRMED, exit nonzero, endpoint use and status lines as the mode requires"
  ],
  "E12-cached": [
    "order1: verifyctl stages PASS, PASS, CACHED, exit nonzero, endpoint use and status lines as the mode requires",
    "order4: verifyctl stages PASS, PASS, CACHED, exit nonzero, endpoint use and status lines as the mode requires"
  ]
};

export function requiredParts(c: Case): RequiredPart[] {
  const required = (containerParts[c] ?? []).map(part => ({ stage: 'containers', part }));
  for (const part of outageParts[c] ?? []) required.push({ stage: 'outage', part });
  for (const name of SERVICE_TESTS[c] ?? []) required.push({ stage: 'services', part: `test "${name}"` });
  if (FOUNDRY[c]) required.push({ stage: 'foundry', part: `forge ${FOUNDRY[c]}` });
  if (c === 'T6') required.push({ stage: 'foundry', part: 'contract test command' });
  if (c === 'T9a') required.push({ stage: 'services', part: 'service test command' });
  return required;
}
