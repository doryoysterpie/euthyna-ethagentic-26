import { parseStrictJson } from '../src/chain/strict-json.ts';
import { checkArtifactPrivacy, checkEvidencePrivacy, LocalIdentifierError, scrubOutput } from './evidence-privacy.ts';
import { checkLog, checkSummary, optionalEvidence, requiredEvidence, settledNames } from './evidence-policy.ts';
// Freezes the evidence directory from a finished acceptance run on a local Anvil chain:
//
//   node apps/services/scripts/freeze-evidence.ts [--from DIR] [--to DIR] [--acceptance-log PATH]
//
// --from is the acceptance output directory (default apps/services/out/acceptance), --to the
// evidence directory (default artifacts/evidence), --acceptance-log the saved output of
// `pnpm test:acceptance`. The complete directory is staged before publication. Every file written is listed in
// INDEX.json with its source, its SHA-256 and the network `local-anvil` (chainId 31337); each
// optional file absent from a local run is listed under `missing` with the reason. A later run on
// another network refills the same names and writes its own network into INDEX.json.

import { checkRunIndex, keepFrozenSet, type EvidenceEntry } from './evidence-index.ts';
import { isGitObjectId, checkReplayArchive } from './replay-archive.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, statSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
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

const files: EvidenceEntry[] = [];
let staged: string;
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
/** A path relative to the repository; a path outside it is never written into the index. */
const rel = (p: string) => {
  const r = relative(repoRoot, p);
  return r.startsWith('..') || isAbsolute(r) ? '(outside the repository)' : r;
};

/** Writes one evidence file and indexes it only if what is on disk is exactly what was meant to be written. */
function put(file: string, source: string, expectedSha: string, write: (dest: string) => void, producer = acceptanceRun) {
  const dest = join(staged, file);
  write(dest);
  const written = sha(dest);
  if (written !== expectedSha) throw new Error(`${file}: the file written differs from its source`);
  files.push({ file, source, sha256: written, ...NETWORK, ...producer });
}
const copy = (file: string, src: string) => {
  if (!existsSync(src) || !statSync(src).isFile() || statSync(src).size === 0) throw new Error(file + ': missing or empty input');
  put(file, rel(src), sha(src), dest => copyFileSync(src, dest));
};
const text = (file: string, source: string, body: string, producer = acceptanceRun) =>
  put(file, source, createHash('sha256').update(body).digest('hex'), (dest) => writeFileSync(dest, body), producer);

/** The acceptance output directory of a scenario: <from>/<scenario>-<orderId>. */
function scenarioDir(scenario: string): string | undefined {
  const name = readdirSync(from).find((d) => d.startsWith(`${scenario}-0x`));
  return name === undefined ? undefined : join(from, name);
}

// Validate the run before staging any evidence.
if (!existsSync(join(from, 'acceptance-summary.json'))) throw new Error('no acceptance-summary.json in the acceptance output: run pnpm test:acceptance first');
const summary = parseStrictJson(readFileSync(join(from, 'acceptance-summary.json'), 'utf8')) as { summary: Parameters<typeof checkSummary>[0]; producingCommit?: string; serviceTotals?: string };
checkSummary(summary.summary);
const log = values['acceptance-log'];
if (!log || !existsSync(log)) throw new Error('missing acceptance transcript');
const transcript = scrubOutput(readFileSync(log, 'utf8'), repoRoot);
checkLog(transcript);
const { producingCommit, serviceTotals } = summary;
const lines = transcript.trimEnd().split(/\r?\n/);
if (typeof producingCommit !== 'string' || !/^[0-9a-f]{40}$/.test(producingCommit) ||
    lines.filter(line => line.startsWith('producing commit: ')).join('\n') !== 'producing commit: ' + producingCommit ||
    spawnSync('git', ['merge-base', '--is-ancestor', producingCommit, 'HEAD'], { cwd: repoRoot }).status !== 0 ||
    spawnSync('git', ['diff', '--quiet', producingCommit, 'HEAD', '--', '.', ':(exclude)artifacts/evidence'], { cwd: repoRoot }).status !== 0) {
  throw new Error('invalid frozen producing commit');
}
if (lines.at(-2) !== 'service tests: ' + serviceTotals) throw new Error('invalid frozen service count');
const timeHeaders = lines.filter(line => line.startsWith('run started: '));
const runStartedAt = timeHeaders[0]?.slice('run started: '.length);
if (timeHeaders.length !== 1 || !runStartedAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(runStartedAt) ||
    !Number.isFinite(Date.parse(runStartedAt))) throw new Error('missing or invalid run identity');
const acceptanceRun = { producingCommit, runStartedAt };
const current = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
if (current.status !== 0 || !isGitObjectId(current.stdout.trim())) throw new Error('missing freezer commit');
const toolRun = { producingCommit: current.stdout.trim(), runStartedAt: new Date().toISOString() };

// Digest agreement on the shared order fixture: the TypeScript digests beside the fixture's
// expected values, and the Foundry parity test that asserts the same expected values.
const fixturePath = join(repoRoot, 'packages', 'shared', 'fixtures', 'order-fixture.json');
const fixture = parseStrictJson(readFileSync(fixturePath, 'utf8')) as {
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
const forgeHome = join(contractsDir, 'cache', 'freeze-home');
mkdirSync(join(forgeHome, '.foundry', 'cache'), { recursive: true });
const forgeOptions = { cwd: contractsDir, encoding: 'utf8' as const,
  env: { ...process.env, HOME: forgeHome, USERPROFILE: forgeHome } };
const forge = spawnSync('forge', ['test', '--match-test', 'testFixtureDigestParity', '-vv'], forgeOptions);
if (forge.status !== 0) throw new Error(`forge test --match-test testFixtureDigestParity exited ${forge.status ?? 'without a status'}; nothing was frozen`);
const forgeLine = forge.stdout.split('\n').find((l) => l.includes('testFixtureDigestParity'));
if (forgeLine === undefined || !/\[PASS\]/.test(forgeLine)) throw new Error('forge did not report testFixtureDigestParity as passed; nothing was frozen');
const parityResult = scrubOutput(forgeLine.trim(), repoRoot);
const forgeAll = spawnSync('forge', ['test', '-vv'], forgeOptions);
if (forgeAll.status !== 0) throw new Error(`forge test -vv exited ${forgeAll.status ?? 'without a status'}; nothing was frozen`);

if (!forgeAll.stdout.trim()) throw new Error('forge test -vv printed no results');

function fill() {
  copy('deployment-manifest.anvil.json', join(from, 'deployment-manifest.anvil.json'));
  // 2. Settled bundles, with each settlement's transaction and decoded calldata beside it.
  for (const [scenario, file] of settledNames) {
    const dir = scenarioDir(scenario);
    if (!dir) throw new Error(file + ': missing order directory');
    copy(`${file}.json`, join(dir, 'AuditBundle.json'));
    copy(`${file}.settlement.json`, join(dir, 'settlement.json'));
    copy(`${file}.calldata.json`, join(dir, 'calldata.json'));
  }

  // 3. Deliberate tamper samples for T7b and T7c.
  const o1 = scenarioDir('order1')!;
  copy('order1-beta-resigned-tamper.json', join(o1, 'order1-beta-resigned-tamper.json'));
  for (const name of ['rogue-authority-bundle.json', 'rogue-authority-settlement.json']) {
    copy(name, join(from, 'rogue-authority', name));
  }

  // 5. Receipt caches and outage-mode results from the acceptance outage stage.
  for (const [scenario, file] of [['order1', 'order1-beta-match-settled'], ['order4', 'order4-alpha-match-settled']] as const) {
    const dir = join(from, 'outage', scenario);
    const caches = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.receipt-cache.json')) : [];
    if (caches.length !== 1) throw new Error(file + ': expected one receipt cache');
    const cache = join(dir, caches[0]!);
    const cacheOrder = (parseStrictJson(readFileSync(cache, 'utf8')) as { orderId?: unknown }).orderId;
    const order = (parseStrictJson(readFileSync(join(staged, file + '.json'), 'utf8')) as { records: { mandate: { message: { orderId?: unknown } } } }).records.mandate.message.orderId;
    if (typeof order !== 'string' || cacheOrder !== order) throw new Error(file + ': receipt cache order mismatch');
    copy(file + '.receipt-cache.json', cache);
    copy(scenario + '-outage-modes.json', join(from, 'outage', scenario + '-outage.json'));
  }

  // 6. Digest agreement on the shared order fixture, checked above.
  text('digest-agreement.json', `${rel(fixturePath)}; forge test --match-test testFixtureDigestParity`,
    `${JSON.stringify({ fixture: rel(fixturePath), typescript: rows, foundry: { test: 'testFixtureDigestParity', result: parityResult } }, null, 2)}\n`, toolRun);

  // 7. Test transcripts.
  text('forge-test-vv.txt', 'forge test -vv', scrubOutput(forgeAll.stdout + forgeAll.stderr, repoRoot), toolRun);
  text('pnpm-test-acceptance.txt', 'pnpm test:acceptance', transcript);
  copy('acceptance-summary.json', join(from, 'acceptance-summary.json'));
  const isolation = join(from, 'check-isolation.txt');
  const isolationText = scrubOutput(readFileSync(isolation, 'utf8'), repoRoot)
    .replace(/^PASS  buyer-agent opening \/data\/vault\/vault\.sqlite fails with EACCES$/gm,
      'PASS  buyer-agent opening <VAULT_STORE> fails with EACCES')
    .replace(/^PASS  image: \/[^\r\n]+?(?= holds (?:PEM private-key header text|\d+ PEM key blocks installed by Debian package))/gm,
      'PASS  image: <IMAGE_FILE>');
  if (!isolationText.trim()) throw new Error('empty isolation transcript');
  text('check-isolation.txt', rel(isolation), isolationText);
  if (files.length !== requiredEvidence.length || !requiredEvidence.every(name => files.some(f => f.file === name))) {
    throw new Error('incomplete frozen file set');
  }
}

function writeIndex(frozen?: { directory: string; note?: string }): void {
  const index = { ...NETWORK, ...acceptanceRun, serviceTotals, cases: Object.fromEntries(summary.summary.map(s => [s.case, s.status])),
    files, missing: optionalEvidence, ...(frozen ? { frozenSets: [frozen] } : {}) };
  const target = join(staged, 'INDEX.json');
  writeFileSync(target, JSON.stringify(index, null, 2) + '\n');
  checkRunIndex((parseStrictJson(readFileSync(target, 'utf8')) as { files: EvidenceEntry[] }).files, files);
}

function checkStagedSnapshot(directory: string): void {
  const report = parseStrictJson(readFileSync(join(directory, 'acceptance-summary.json'), 'utf8')) as typeof summary;
  checkSummary(report.summary);
  checkLog(readFileSync(join(directory, 'pnpm-test-acceptance.txt'), 'utf8'));
}

function publishSnapshot(): void {
  if (!existsSync(to)) {
    renameSync(staged, to);
    return;
  }
  const exchanged = spawnSync('python3', [join(import.meta.dirname, 'exchange-directories.py'), staged, to]);
  if (exchanged.status !== 0) throw new Error('could not atomically replace the evidence directory');
}

function publish(): void {
  mkdirSync(dirname(to), { recursive: true });
  const temp = mkdtempSync(join(dirname(to), '.freeze-'));
  staged = join(temp, 'next');
  try {
    mkdirSync(staged);
    fill();

    const lock = to + '.publish-lock';
    mkdirSync(lock);
    try {
      const previousSet = join(to, 'sepolia');
      const hasFrozen = lstatSync(previousSet, { throwIfNoEntry: false }) !== undefined;
      const frozen = hasFrozen ? keepFrozenSet(previousSet, join(staged, 'sepolia'), repoRoot) : undefined;
      writeIndex(frozen);
      checkEvidencePrivacy(staged);
      const replay = join(to, 'breaks');
      if (to === join(repoRoot, 'artifacts', 'evidence') || lstatSync(replay, { throwIfNoEntry: false })) {
        checkReplayArchive(replay);
        const copy = join(staged, 'breaks');
        cpSync(replay, copy, { recursive: true });
        checkReplayArchive(copy);
        checkArtifactPrivacy(copy);
      }
      checkStagedSnapshot(staged);
      publishSnapshot();
    } finally {
      rmSync(lock, { recursive: true });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ to: rel(to), files: files.length, missing: optionalEvidence.map(m => m.file) }));
}

try {
  publish();
} catch (error) {
  if (!(error instanceof LocalIdentifierError)) throw error;
  console.error('Error: ' + error.message);
  process.exitCode = 1;
}
