// Freezes the evidence directory from a finished acceptance run on a local Anvil chain:
//
//   node apps/services/scripts/freeze-evidence.ts [--from DIR] [--to DIR] [--acceptance-log PATH]
//
// --from is the acceptance output directory (default apps/services/out/acceptance), --to the
// evidence directory (default artifacts/evidence), --acceptance-log the saved output of
// `pnpm test:acceptance`. The directory is emptied and refilled. Every file written is listed in
// INDEX.json with its source, its SHA-256 and the network `local-anvil` (chainId 31337); each
// expected file this run cannot produce is listed under `missing` with the reason. A later run on
// another network refills the same names and writes its own network into INDEX.json.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { recordTypes, type RecordName } from '@euthyna/shared';
import { digestOf, parseSigned } from '../src/records/wire.ts';

const servicesDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(servicesDir, '..', '..');
const { values } = parseArgs({
  options: {
    from: { type: 'string', default: join(servicesDir, 'out', 'acceptance') },
    to: { type: 'string', default: join(repoRoot, 'artifacts', 'evidence') },
    'acceptance-log': { type: 'string' },
  },
});
const from = resolve(values.from);
const to = resolve(values.to);
const contractsDir = resolve(process.env.CONTRACTS_DIR ?? join(repoRoot, 'contracts'));
const NETWORK = { network: 'local-anvil', chainId: 31337 } as const;

interface Entry { file: string; source: string; sha256: string; network: string; chainId: number }
const files: Entry[] = [];
const missing: { file: string; reason: string }[] = [];
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
/** A path relative to the repository; a path outside it is never written into the index. */
const rel = (p: string) => {
  const r = relative(repoRoot, p);
  return r.startsWith('..') || isAbsolute(r) ? '(outside the repository)' : r;
};

/** Writes one evidence file and indexes it only if what is on disk is exactly what was meant to be written. */
function put(file: string, source: string, expectedSha: string, write: (dest: string) => void) {
  const dest = join(to, file);
  write(dest);
  const written = sha(dest);
  if (written !== expectedSha) throw new Error(`${file}: the file written differs from its source`);
  files.push({ file, source, sha256: written, ...NETWORK });
}
const copy = (file: string, src: string) => put(file, rel(src), sha(src), (dest) => copyFileSync(src, dest));
const text = (file: string, source: string, body: string) =>
  put(file, source, createHash('sha256').update(body).digest('hex'), (dest) => writeFileSync(dest, body));

/** The acceptance output directory of a scenario: <from>/<scenario>-<orderId>. */
function scenarioDir(scenario: string): string | undefined {
  const name = readdirSync(from).find((d) => d.startsWith(`${scenario}-0x`));
  return name === undefined ? undefined : join(from, name);
}

// Everything that can stop the freeze runs before the evidence directory is emptied.
if (!existsSync(join(from, 'acceptance-summary.json'))) throw new Error('no acceptance-summary.json in the acceptance output: run pnpm test:acceptance first');
const summary = JSON.parse(readFileSync(join(from, 'acceptance-summary.json'), 'utf8')) as { summary: { case: string; status: string }[] };
const notPassed = summary.summary.filter((s) => s.status !== 'PASS');
if (summary.summary.length === 0 || notPassed.length > 0) {
  throw new Error(`the acceptance run has ${notPassed.length} of ${summary.summary.length} cases not PASS; nothing was frozen`);
}

// Digest agreement on the shared order fixture: the TypeScript digests beside the fixture's
// expected values, and the Foundry parity test that asserts the same expected values.
const fixturePath = join(repoRoot, 'packages', 'shared', 'fixtures', 'order-fixture.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
  domain: Parameters<typeof digestOf>[0];
  records: Record<string, { message: Record<string, unknown>; signature: string }>;
  expectedDigests: Record<string, string>;
};
const KINDS: Record<string, RecordName> = {
  mandate: 'Mandate', alpha: 'QuoteEnvelope', beta: 'QuoteEnvelope', acceptance: 'OrderAcceptance',
  releaseRequest: 'ReleaseRequest', deliveryAck: 'DeliveryAck', releaseReceipt: 'ReleaseReceipt', result: 'VerificationResult',
};
const toWire = (kind: RecordName, raw: { message: Record<string, unknown>; signature: string }) => ({
  signature: raw.signature,
  message: Object.fromEntries((recordTypes[kind] as unknown as { name: string; type: string }[]).map((f) => {
    const v = raw.message[f.name];
    return [f.name, f.type === 'uint64' || f.type === 'uint256' ? String(v) : v];
  })),
});
const rows = Object.entries(KINDS).map(([key, kind]) => {
  const ts = digestOf(fixture.domain, kind, parseSigned(kind, toWire(kind, fixture.records[key]!)).message);
  return { key, typescript: ts, expected: fixture.expectedDigests[key]!, agree: ts === fixture.expectedDigests[key] };
});
if (rows.some((r) => !r.agree)) throw new Error(`${rows.filter((r) => !r.agree).length} fixture digests disagree with the expected values; nothing was frozen`);
const forge = spawnSync('forge', ['test', '--match-test', 'testFixtureDigestParity', '-vv'], { cwd: contractsDir, encoding: 'utf8' });
if (forge.status !== 0) throw new Error(`forge test --match-test testFixtureDigestParity exited ${forge.status ?? 'without a status'}; nothing was frozen`);
const forgeLine = forge.stdout.split('\n').find((l) => l.includes('testFixtureDigestParity'));
if (forgeLine === undefined || !/\[PASS\]/.test(forgeLine)) throw new Error('forge did not report testFixtureDigestParity as passed; nothing was frozen');
const forgeAll = spawnSync('forge', ['test', '-vv'], { cwd: contractsDir, encoding: 'utf8' });
if (forgeAll.status !== 0) throw new Error(`forge test -vv exited ${forgeAll.status ?? 'without a status'}; nothing was frozen`);

if (!forgeAll.stdout.trim()) throw new Error('forge test -vv printed no results');

rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });

// 1. Deployment manifest of the local chain the acceptance run deployed, saved by that run.
const manifestPath = join(from, 'deployment-manifest.anvil.json');
if (existsSync(manifestPath)) copy('deployment-manifest.anvil.json', manifestPath);
else missing.push({ file: 'deployment-manifest.anvil.json', reason: 'no deployment manifest in the acceptance output' });
missing.push({ file: 'deployment-manifest.sepolia.json', reason: 'filled by the Sepolia run' });

// 2. Settled bundles, with each settlement's transaction and decoded calldata beside it.
const SETTLED: [scenario: string, file: string][] = [
  ['order1', 'order1-beta-match-settled'],
  ['order2', 'order2-recovered-settled'],
  ['order4', 'order4-alpha-match-settled'],
  ['order5', 'order5-mismatch-settled'],
];
for (const [scenario, file] of SETTLED) {
  const dir = scenarioDir(scenario);
  if (dir === undefined || !existsSync(join(dir, 'AuditBundle.json'))) {
    missing.push({ file: `${file}.json`, reason: `no ${scenario} bundle in the acceptance output` });
    continue;
  }
  copy(`${file}.json`, join(dir, 'AuditBundle.json'));
  copy(`${file}.settlement.json`, join(dir, 'settlement.json'));
  copy(`${file}.calldata.json`, join(dir, 'calldata.json'));
}

// 3. Deliberate tamper samples for T7b and T7c.
const o1 = scenarioDir('order1');
const tamper = o1 && join(o1, 'order1-beta-resigned-tamper.json');
if (tamper && existsSync(tamper)) copy('order1-beta-resigned-tamper.json', tamper);
else missing.push({ file: 'order1-beta-resigned-tamper.json', reason: 'not in the acceptance output' });
const rogue = join(from, 'rogue-authority');
if (existsSync(join(rogue, 'rogue-authority-bundle.json'))) {
  copy('rogue-authority-bundle.json', join(rogue, 'rogue-authority-bundle.json'));
  copy('rogue-authority-settlement.json', join(rogue, 'rogue-authority-settlement.json'));
} else missing.push({ file: 'rogue-authority-bundle.json', reason: 'not in the acceptance output' });

// 4. Signed local refusal and decision records: the services do not produce them yet.
for (const file of ['order2-forbidden-field-refusal.json', 'order3-no-eligible-provider.json', 't10a-order-reserved-refusal.json']) {
  missing.push({ file, reason: 'no signed record type for refusals or halts exists yet' });
}

// 5. Receipt caches and outage-mode results from the acceptance outage stage.
for (const [scenario, file] of [['order1', 'order1-beta-match-settled'], ['order4', 'order4-alpha-match-settled']] as const) {
  const dir = join(from, 'outage', scenario);
  const cache = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.receipt-cache.json')) : undefined;
  const bundlePath = join(to, `${file}.json`);
  const cacheOrder = cache && (JSON.parse(readFileSync(join(dir, cache), 'utf8')) as { orderId: string }).orderId;
  const bundleOrder = existsSync(bundlePath) && (JSON.parse(readFileSync(bundlePath, 'utf8')) as { records: { mandate: { message: { orderId: string } } } }).records.mandate.message.orderId;
  if (!cache) missing.push({ file: `${file}.receipt-cache.json`, reason: 'no outage stage output for this order' });
  else if (cacheOrder !== bundleOrder) missing.push({ file: `${file}.receipt-cache.json`, reason: 'the receipt cache is for another order than the frozen bundle' });
  else copy(`${file}.receipt-cache.json`, join(dir, cache));
  const results = join(from, 'outage', `${scenario}-outage.json`);
  if (existsSync(results)) copy(`${scenario}-outage-modes.json`, results);
  else missing.push({ file: `${scenario}-outage-modes.json`, reason: 'no outage stage output for this order' });
}

// 6. Digest agreement on the shared order fixture, checked above.
text('digest-agreement.json', `${rel(fixturePath)}; forge test --match-test testFixtureDigestParity`,
  `${JSON.stringify({ fixture: rel(fixturePath), typescript: rows, foundry: { test: 'testFixtureDigestParity', result: forgeLine.trim() } }, null, 2)}\n`);

// 7. Test transcripts.
text('forge-test-vv.txt', 'forge test -vv', forgeAll.stdout + forgeAll.stderr);
const log = values['acceptance-log'];
if (log && existsSync(log)) put('pnpm-test-acceptance.txt', 'pnpm test:acceptance', sha(resolve(log)), (dest) => copyFileSync(resolve(log), dest));
else missing.push({ file: 'pnpm-test-acceptance.txt', reason: 'no --acceptance-log given' });
copy('acceptance-summary.json', join(from, 'acceptance-summary.json'));
if (existsSync(join(from, 'check-isolation.txt'))) copy('check-isolation.txt', join(from, 'check-isolation.txt'));
else missing.push({ file: 'check-isolation.txt', reason: 'no isolation check output in the acceptance output' });
missing.push({ file: 'surface-inspection.md', reason: 'written from the Sepolia run: it needs explorer links' });

writeFileSync(join(to, 'INDEX.json'), `${JSON.stringify({ ...NETWORK, cases: Object.fromEntries(summary.summary.map((s) => [s.case, s.status])), files, missing }, null, 2)}\n`);
console.log(JSON.stringify({ to: rel(to), files: files.length, missing: missing.map((m) => m.file) }));
