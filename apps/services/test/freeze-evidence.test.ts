import { checkArtifactPrivacy, LocalIdentifierError } from '../scripts/evidence-privacy.ts';
import { CASES, requiredParts } from '../scripts/acceptance-plan.ts';
// scripts/freeze-evidence.ts against a stub forge on PATH and a small acceptance output: a run with
// a case not PASS, a forge failure, or a parity test not reported as passed is refused before the
// evidence directory is touched; a good run writes each file exactly as its source.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, rmSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '..', 'scripts', 'freeze-evidence.ts');
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

function setUp(statuses: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-evidence-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'forge'),
    `#!/bin/sh
case "$*" in
  *--match-test*) [ "$STUB_PARITY" = fail-exit ] && { echo "[FAIL] testFixtureDigestParity()"; exit 1; }
                  [ "$STUB_PARITY" = fail-line ] && { echo "[FAIL] testFixtureDigestParity()"; exit 0; }
                  echo "[PASS] testFixtureDigestParity() (gas: 1)" ;;
  *) [ "$STUB_ALL" = empty ] && exit 0; echo "all forge tests"; [ "$STUB_ALL" = fail ] && exit 1 ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'forge'), 0o755);
  const from = join(dir, 'from-marker-dir');
  mkdirSync(from);
  const summary = CASES.map((id, i) => ({ case: id, status: statuses[i] ?? (id === 'T3' ? 'PARTLY COVERED' : 'PASS'),
    ...(id === 'T3' ? { notCovered: 'no signed ReleaseRefusal record: the refusal is a 403 response' } : {}),
    parts: requiredParts(id).map(({ part }) => ({ case: id, part, ok: true })) }));
  const producingCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const serviceTotals = 'tests 5, pass 5, fail 0';
  writeFileSync(join(from, 'acceptance-summary.json'), JSON.stringify({summary, producingCommit, serviceTotals}));
  const log = join(dir, 'command.log');
  writeFileSync(log, ['producing commit: ' + producingCommit, 'run started: 2026-01-02T03:04:05Z', ...CASES.flatMap(id => id === 'T3'
    ? ['PARTLY COVERED T3', '          not covered: no signed ReleaseRefusal record: the refusal is a 403 response'] : ['PASS    ' + id]), 'service tests: tests 5, pass 5, fail 0',
    `acceptance: ${CASES.length} cases run, ${CASES.length - 1} pass, 1 partly covered, 0 fail, 0 not run`].join('\n') + '\n');
  writeFileSync(join(from, 'check-isolation.txt'), 'isolation check: all passed\n');
  writeFileSync(join(from, 'deployment-manifest.anvil.json'), '{}');
  for (const n of ['1', '2', '4', '5']) {
    const order = join(from, 'order' + n + '-0x1234');
    mkdirSync(order);
    writeFileSync(join(order, 'AuditBundle.json'), JSON.stringify({records:{mandate:{message:{orderId:n}}}}));
    for (const f of ['settlement.json', 'calldata.json']) writeFileSync(join(order, f), '{}');
    if (n === '1') writeFileSync(join(order, 'order1-beta-resigned-tamper.json'), '{}');
    if (n === '1' || n === '4') {
      const outage = join(from, 'outage', 'order' + n);
      mkdirSync(outage, { recursive: true });
      writeFileSync(join(outage, 'sample.receipt-cache.json'), JSON.stringify({orderId:n}));
      writeFileSync(join(from, 'outage', 'order' + n + '-outage.json'), '[]');
    }
  }
  mkdirSync(join(from, 'rogue-authority'));
  for (const f of ['rogue-authority-bundle.json', 'rogue-authority-settlement.json'])
    writeFileSync(join(from, 'rogue-authority', f), '{}');
  const to = join(dir, 'evidence');
  mkdirSync(to);
  writeFileSync(join(to, 'kept.txt'), 'the evidence before the run\n');
  const contracts = join(dir, 'contracts');
  mkdirSync(contracts);
  return { dir, bin, from, to, contracts, log };
}

function freeze(s: ReturnType<typeof setUp>, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, '--from', s.from, '--to', s.to, '--acceptance-log', s.log], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, CONTRACTS_DIR: s.contracts, ...env },
    encoding: 'utf8',
  });
}

const untouched = (s: ReturnType<typeof setUp>) => assert.deepEqual(readdirSync(s.to), ['kept.txt'], 'the evidence directory was changed');

for (const [name, statuses, env, said] of [
  ['an acceptance run with a case not PASS', ['PASS', 'FAIL'], {}, /case did not pass/],
  ['the forge parity test exiting nonzero', undefined, { STUB_PARITY: 'fail-exit' }, /testFixtureDigestParity exited 1; nothing was frozen/],
  ['the forge parity test not reported as passed', undefined, { STUB_PARITY: 'fail-line' }, /did not report testFixtureDigestParity as passed; nothing was frozen/],
  ['forge test -vv returning an empty result', undefined, { STUB_ALL: 'empty' }, /forge test -vv printed no results/],
  ['forge test -vv exiting nonzero', undefined, { STUB_ALL: 'fail' }, /forge test -vv exited 1; nothing was frozen/],
] as const) {
  test(`${name} is refused before the evidence directory is touched`, () => {
    const s = setUp(statuses ? [...statuses] : undefined);
    const r = freeze(s, env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, said);
    untouched(s);
  });
}

test('a missing acceptance summary is refused without naming the path it was given', () => {
  const s = setUp();
  const r = spawnSync(process.execPath, [script, '--from', join(s.from, 'absent'), '--to', s.to, '--acceptance-log', s.log], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, CONTRACTS_DIR: s.contracts },
    encoding: 'utf8',
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no acceptance-summary.json in the acceptance output/);
  assert.ok(!r.stderr.includes('from-marker-dir'), 'the refusal repeats its input');
  untouched(s);
});

test('a good run writes each indexed file exactly as its source and indexes its SHA-256', () => {
  const s = setUp();
  const r = freeze(s);
  assert.equal(r.status, 0, r.stderr);
  const index = JSON.parse(readFileSync(join(s.to, 'INDEX.json'), 'utf8')) as { files: { file: string; sha256: string }[] };
  for (const f of index.files) assert.equal(sha(join(s.to, f.file)), f.sha256, f.file);
  for (const name of ['acceptance-summary.json', 'check-isolation.txt']) {
    assert.equal(readFileSync(join(s.to, name), 'utf8'), readFileSync(join(s.from, name), 'utf8'), `${name} differs from its source`);
  }
  assert.equal(readFileSync(join(s.to, 'forge-test-vv.txt'), 'utf8'), 'all forge tests\n');
});

test('the isolation transcript preserves checks without container filenames', () => {
  const s = setUp();
  const lines = [
    'PASS  buyer-agent opening /data/vault/vault.sqlite fails with EACCES',
    'PASS  image: /usr/local/bin/node holds PEM private-key header text with no key body',
    'PASS  image: /usr/lib/libsample.so holds 2 PEM key blocks installed by Debian package sample, not a service credential',
  ];
  writeFileSync(join(s.from, 'check-isolation.txt'), lines.join('\n'));
  assert.equal(freeze(s).status, 0, 'container paths prevented publication');
  const saved = readFileSync(join(s.to, 'check-isolation.txt'), 'utf8');
  assert.equal(saved, lines.join('\n').replace('/data/vault/vault.sqlite', '<VAULT_STORE>')
    .replace('/usr/local/bin/node', '<IMAGE_FILE>').replace('/usr/lib/libsample.so', '<IMAGE_FILE>'));
});

test('the freezer refuses an ancestor with different producing code', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
  const code = ['--', '.', ':(exclude)artifacts/evidence'];
  const changed = execFileSync('git', ['log', '-1', '--format=%H', 'HEAD', ...code], { encoding: 'utf8' }).trim();
  const ancestor = execFileSync('git', ['rev-parse', changed + '^'], { encoding: 'utf8' }).trim();
  assert.equal(spawnSync('git', ['diff', '--quiet', ancestor, 'HEAD', ...code]).status, 1, 'fixture needs a code change');
  const path = join(s.from, 'acceptance-summary.json');
  const summary = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(s.log, readFileSync(s.log, 'utf8').replace(summary.producingCommit, ancestor));
  writeFileSync(path, JSON.stringify({ ...summary, producingCommit: ancestor }));
  assert.equal(freeze(s).status, 1, 'different producing code accepted');
  untouched(s);
});

for (const field of ['producing commit', 'service count']) {
  test('the freezer refuses a mismatched ' + field, t => {
    const s = setUp();
    t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
    const path = join(s.from, 'acceptance-summary.json');
    const summary = JSON.parse(readFileSync(path, 'utf8'));
    if (field === 'producing commit') {
      const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
      const future = git('-c', 'user.name=fixture', '-c', 'user.email=fixture@users.noreply.github.com',
        'commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', 'HEAD', '-m', 'Record test output');
      writeFileSync(s.log, readFileSync(s.log, 'utf8').replace(summary.producingCommit, future));
      summary.producingCommit = future;
    } else summary.serviceTotals = 'tests 6, pass 6, fail 0';
    writeFileSync(path, JSON.stringify(summary));
    const result = freeze(s);
    assert.equal(result.status, 1, field + ' accepted');
    assert.ok(result.stderr.includes('invalid frozen ' + field));
    untouched(s);
  });
}

for (const kind of ['missing bundle', 'missing cache', 'missing outage result', 'empty log', 'truncated log', 'missing case', 'stale part']) {
  test(`freeze refuses ${kind} and preserves the previous directory`, () => {
    const s = setUp();
    if (kind === 'missing bundle') rmSync(join(s.from, 'order1-0x1234', 'AuditBundle.json'));
    if (kind === 'missing cache') rmSync(join(s.from, 'outage', 'order1', 'sample.receipt-cache.json'));
    if (kind === 'missing outage result') rmSync(join(s.from, 'outage', 'order4-outage.json'));
    if (kind === 'empty log') writeFileSync(s.log, '');
    if (kind === 'truncated log') writeFileSync(s.log, readFileSync(s.log, 'utf8').split('\n').slice(1).join('\n'));
    if (kind === 'missing case' || kind === 'stale part') {
      const path = join(s.from, 'acceptance-summary.json');
      const report = JSON.parse(readFileSync(path, 'utf8'));
      if (kind === 'missing case') report.summary.pop();
      else report.summary[0].parts[0].part = 'obsolete';
      writeFileSync(path, JSON.stringify(report));
    }
    assert.equal(freeze(s).status, 1, 'freeze accepted ' + kind);
    untouched(s);
  });
}

test('a late digest failure preserves the published index and files', () => {
  const s = setUp();
  const preload = join(s.bin, 'short.cjs');
  writeFileSync(preload, `const fs = require('node:fs'); const copy = fs.copyFileSync;
    fs.copyFileSync = (src, dest) => dest.endsWith('.calldata.json') ? fs.writeFileSync(dest, '') : copy(src, dest);
    require('node:module').syncBuiltinESMExports();`);
  const r = freeze(s, { NODE_OPTIONS: '--require=' + preload });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /file written differs/);
  untouched(s);
});

for (const [label, marker] of [
  ['macOS path', ['', 'Users', 'fixture', 'file'].join('/')],
  ['Unix path', ['', 'home', 'fixture', 'file'].join('/')],
  ['Windows path', ['C:', 'Users', 'fixture', 'file'].join(String.fromCharCode(92))],
  ['account name', userInfo().username],
  ['stack frame URL', '(file:' + '///private/var/folders/74/abc/T/run/contracts.ts:49:11)'],
  ['temporary file URL', 'file:' + '///tmp/report'],
  ['bracketed path', '[/tmp/build/out]'],
  ['quoted path', '`/private/var/x/y`'],
  ['tagged path', '<path>/var/folders/cache'],
  ['semicolon path', 'a;/opt/runner/work'],
  ['tilde path', '~' + '/work/report'],
  ['drive after punctuation', 'value>' + ['Q:', 'report.txt'].join(String.fromCharCode(92))],
  ['upper-case account name', userInfo().username.toUpperCase()],
  ...['lan', 'corp', 'home', 'localdomain'].map(suffix => [suffix + ' host', ['builder-mbp', suffix].join('.')] as const),
  ['nested internal host', ['ci-runner-7', 'corp', 'internal'].join('.')],
  ['temporary path', ['', 'tmp', 'sample'].join('/')],
  ['system cache path', ['', 'var', 'folders', 'sample'].join('/')],
  ['private path', ['', 'private', 'sample'].join('/')],
  ['drive path', ['D:', 'sample', 'report.txt'].join(String.fromCharCode(92))],
  ['encoded path', '%2F' + ['tmp', 'sample'].join('%2F')],
  ['machine hostname', hostname()],
  ['local hostname', ['station', 'local'].join('.')],
  ['email address', 'operator' + '@' + 'example.org'],
] as const) {
  test('the freeze refuses a payload containing a ' + label, t => {
    const s = setUp();
    t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
    writeFileSync(join(s.from, 'deployment-manifest.anvil.json'), JSON.stringify({ marker }));
    const run = freeze(s);
    assert.equal(run.status, 1, 'local identifier was published');
    assert.match(run.stderr, /^Error: frozen evidence contains a local identifier$/m);
    assert.ok(!run.stderr.includes(marker), 'refusal repeated the local identifier');
    untouched(s);
  });
}

test('the freeze keeps container paths and loopback URLs', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
  writeFileSync(join(s.from, 'deployment-manifest.anvil.json'), JSON.stringify({
    container: '/app/docker/addresses.json', rpc: 'http://127.0.0.1:8545',
  }));
  assert.equal(freeze(s).status, 0, 'container path or loopback URL refused');
});

test('both forge runs can write their checkout-local signature cache', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
  const stub = join(s.bin, 'forge');
  const old = readFileSync(stub, 'utf8');
  const hook = [
    'case "$HOME" in "$CONTRACTS_DIR"/cache/*) ;; *) exit 74 ;; esac',
    'test -d "$HOME/.foundry/cache" || exit 75',
    'echo call >> "$HOME/.foundry/cache/calls" || exit 76',
  ].join('\n');
  writeFileSync(stub, old.replace('#!/bin/sh', '#!/bin/sh\n' + hook));
  const run = freeze(s);
  assert.equal(run.status, 0, 'forge cache is outside the checkout or unwritable');
  assert.equal(readFileSync(join(s.contracts, 'cache', 'freeze-home', '.foundry', 'cache', 'calls'), 'utf8'), 'call\ncall\n');
});


const replaySource = resolve(import.meta.dirname, '../../../artifacts/evidence/breaks');

test('freezing keeps every published replay file at its original path and outside the local index', () => {
  const s = setUp();
  const replay = join(s.to, 'breaks');
  cpSync(replaySource, replay, { recursive: true });
  const run = freeze(s);
  assert.equal(run.status, 0, 'replay archive prevented publication');
  assert.ok(existsSync(replay), 'replay archive was removed');
  assert.deepEqual(readdirSync(replay).sort(), readdirSync(replaySource).sort());
  for (const name of readdirSync(replay)) {
    assert.ok(sha(join(replay, name)) === sha(join(replaySource, name)), 'a replay file changed');
  }
  const index = JSON.parse(readFileSync(join(s.to, 'INDEX.json'), 'utf8'));
  assert.ok(index.files.every((entry: {file: string}) => !entry.file.startsWith('breaks')), 'replay files entered the local index');
});

test('a changed replay patch refuses the freeze and keeps the previous evidence', () => {
  const s = setUp();
  const replay = join(s.to, 'breaks');
  cpSync(replaySource, replay, { recursive: true });
  const name = readdirSync(replay).find(name => name.endsWith('.patch'))!;
  writeFileSync(join(replay, name), 'changed patch');
  const run = freeze(s);
  assert.ok(run.status === 1, 'a changed replay patch was accepted');
  assert.match(run.stderr, /replay archive differs from the committed files/);
  assert.ok(existsSync(join(s.to, 'kept.txt')), 'the previous evidence was removed');
});

const archivePaths = [
  ['temporary root', ['', 'tmp'].join('/')],
  ['private temporary directory', ['', 'private', 'tmp'].join('/')],
  ['system temporary folders', ['', 'var', 'folders'].join('/')],
  ['file URL', 'file:' + '//sample'],
  ['drive path', ['D:', 'sample'].join('\\')],
] as const;

for (const [label, marker] of archivePaths) {
  test('the replay artifact scan refuses a ' + label, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-privacy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'sample.patch'), '+location=' + marker);
    assert.throws(() => checkArtifactPrivacy(dir), LocalIdentifierError, 'artifact scan accepted ' + label);
  });
}

test('a copied local index names the input that produced each digest', t => {
  const s = setUp();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const hook = join(s.bin, 'index.cjs');
  writeFileSync(hook, `const fs = require('node:fs'); const write = fs.writeFileSync;
    fs.writeFileSync = (dest, data, ...args) => {
      if (String(dest).endsWith('/INDEX.json')) {
        const index = JSON.parse(data);
        index.files[0].source = 'a previous run';
        data = JSON.stringify(index);
      }
      return write(dest, data, ...args);
    }; require('node:module').syncBuiltinESMExports();`);
  const result = freeze(s, { NODE_OPTIONS: '--require=' + hook });
  assert.equal(result.status, 1, 'accepted an entry the run did not produce');
  assert.ok(result.stderr.includes('indexed source differs from run output: deployment-manifest.anvil.json'));
  untouched(s);
});

test('a local freeze preserves the on-chain run, labels and file digests', t => {
  const s = setUp();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const set = join(s.to, 'sepolia');
  mkdirSync(set);
  writeFileSync(join(set, 'order1.json'), 'settled fixture');
  const original = JSON.stringify({ chainId: 11155111, run: { commit: 'a'.repeat(40) },
    files: [{ file: 'order1.json', source: 'original on-chain run', chainId: 11155111, sha256: sha(join(set, 'order1.json')) }] });
  writeFileSync(join(set, 'INDEX.json'), original);
  const result = freeze(s);
  assert.equal(result.status, 0, 'frozen set prevented publication');
  assert.ok(existsSync(join(set, 'INDEX.json')), 'on-chain index was removed');
  assert.ok(readFileSync(join(set, 'INDEX.json'), 'utf8') === original, 'frozen on-chain label changed');
  assert.ok(readFileSync(join(set, 'order1.json'), 'utf8') === 'settled fixture', 'frozen on-chain bytes changed');
});

test('a failing post-freeze check leaves the previous snapshot and no staging files', t => {
  const s = setUp();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const originalFiles = readdirSync(s.dir).sort();
  const originalSnapshot = sha(join(s.to, 'kept.txt'));
  const summary = join(s.from, 'acceptance-summary.json');
  const report = JSON.parse(readFileSync(summary, 'utf8'));
  report.summary.find((row: { case: string }) => row.case === 'T3').status = 'PASS';
  const changed = join(s.bin, 'stale-summary.json');
  writeFileSync(changed, JSON.stringify(report));
  const forge = join(s.bin, 'forge');
  writeFileSync(forge, readFileSync(forge, 'utf8').replace('#!/bin/sh', '#!/bin/sh\ncp "$CHANGED" "$SUMMARY" || exit 1'));
  const result = freeze(s, { CHANGED: changed, SUMMARY: summary });
  assert.equal(result.status, 1, 'post-freeze check accepted stale T3 coverage');
  assert.ok(result.stderr.includes('acceptance case did not pass: T3'), 'missing staged-snapshot failure');
  assert.deepEqual(readdirSync(s.dir).sort(), originalFiles, 'staging files survived the failed freeze');
  untouched(s);
  assert.ok(sha(join(s.to, 'kept.txt')) === originalSnapshot, 'the previous snapshot changed');
});

for (const [label, id, accepted] of [
  ['40 digits', 'a'.repeat(40), true], ['64 digits', 'a'.repeat(64), true],
  ['39 digits', 'a'.repeat(39), false], ['41 digits', 'a'.repeat(41), false],
  ['63 digits', 'a'.repeat(63), false], ['non-hex', 'g' + 'a'.repeat(39), false],
] as const) {
  test('the freezer checks producing commit ID format: ' + label, t => {
    const s = setUp();
    t.after(() => rmSync(s.dir, { recursive: true, force: true }));
    const path = join(s.from, 'acceptance-summary.json');
    const summary = JSON.parse(readFileSync(path, 'utf8'));
    const actual = summary.producingCommit;
    writeFileSync(s.log, readFileSync(s.log, 'utf8').replace(actual, id));
    writeFileSync(path, JSON.stringify({ ...summary, producingCommit: id }));
    writeFileSync(join(s.bin, 'git'), [
      '#!/bin/sh', 'case "$1" in', 'merge-base|diff) exit 0;;',
      `rev-parse) echo '${actual}';;`, '*) exit 2;;', 'esac',
    ].join('\n'), { mode: 0o700 });
    const result = freeze(s);
    assert.equal(result.status, accepted ? 0 : 1, label + (accepted ? ' refused' : ' accepted'));
    if (!accepted) assert.ok(result.stderr.includes('invalid frozen producing commit'), 'missing commit ID refusal');
  });
}
