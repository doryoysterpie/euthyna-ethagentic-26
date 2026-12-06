import { evidenceSource } from '../scripts/evidence-policy.ts';
import { CASES, requiredParts } from '../scripts/acceptance-plan.ts';
// scripts/freeze-evidence.ts against a stub forge on PATH and a small acceptance output: a run with
// a case not PASS, a forge failure, or a parity test not reported as passed is refused before the
// evidence directory is touched; a good run writes each file exactly as its source.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, rmSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname, tmpdir, userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '..', 'scripts', 'freeze-evidence.ts');
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

function setUp(statuses: string[] = [], dir = mkdtempSync(join(tmpdir(), 'freeze-evidence-'))) {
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
  const summary = CASES.map((id, i) => ({ case: id, status: statuses[i] ?? 'PASS',
    parts: requiredParts(id).map(({ part }) => ({ case: id, part, ok: true })) }));
  writeFileSync(join(from, 'acceptance-summary.json'), JSON.stringify({summary}));
  const log = join(dir, 'command.log');
  writeFileSync(log, [...CASES.map(id => 'PASS    ' + id), 'service tests: tests 5, pass 5, fail 0',
    `acceptance: ${CASES.length} cases run, ${CASES.length} pass, 0 fail, 0 not run`].join('\n') + '\n');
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
  return { bin, from, to, contracts, log };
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
  assert.match(r.stderr, /^Error: order1-beta-match-settled\.calldata\.json: the file written differs from its source$/m,
    'short copy did not identify the affected file');
  untouched(s);
});

test('receipt cache selection ignores unrelated files in the outage directory', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.from, '..'), { recursive: true, force: true }));
  writeFileSync(join(s.from, 'outage', 'order1', 'transport.json'), '{}');
  assert.equal(freeze(s).status, 0, 'unrelated outage file counted as a receipt cache');
  const cached = readFileSync(join(s.to, 'order1-beta-match-settled.receipt-cache.json'), 'utf8');
  assert.equal(JSON.parse(cached).orderId, '1');
});

for (const issue of ['absent directory', 'two receipt caches', 'different order', 'non-string order'] as const) {
  test('receipt cache rejection names the fault for ' + issue, t => {
    const s = setUp();
    t.after(() => rmSync(resolve(s.from, '..'), { recursive: true, force: true }));
    const dir = join(s.from, 'outage', 'order1');
    const cache = join(dir, 'sample.receipt-cache.json');
    if (issue === 'absent directory') rmSync(dir, { recursive: true });
    if (issue === 'two receipt caches') writeFileSync(join(dir, 'other.receipt-cache.json'), readFileSync(cache));
    if (issue === 'different order') writeFileSync(cache, JSON.stringify({ orderId: '4' }));
    if (issue === 'non-string order') {
      writeFileSync(cache, JSON.stringify({ orderId: 1 }));
      writeFileSync(join(s.from, 'order1-0x1234', 'AuditBundle.json'), JSON.stringify({ records: { mandate: { message: { orderId: 1 } } } }));
    }
    const r = freeze(s);
    const msg = issue === 'absent directory' || issue === 'two receipt caches' ? 'expected one receipt cache' : 'receipt cache order mismatch';
    assert.equal(r.status, 1, 'invalid receipt cache accepted');
    assert.ok(r.stderr.split('\n').includes('Error: order1-beta-match-settled: ' + msg), 'receipt cache fault not identified');
    assert.ok(!r.stderr.includes(s.from), 'receipt cache error echoed the source path');
    untouched(s);
  });
}

function inject(s: ReturnType<typeof setUp>, statements: string) {
  const path = join(s.bin, 'publication.cjs');
  writeFileSync(path, "const fs = require('node:fs'); const path = require('node:path');\n" +
    statements + "\nrequire('node:module').syncBuiltinESMExports();\n");
  return { NODE_OPTIONS: '--require=' + path };
}

test('publishing to a new destination reports every indexed file and optional entry', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.from, '..'), { recursive: true, force: true }));
  rmSync(s.to, { recursive: true });
  const run = freeze(s);
  assert.equal(run.status, 0, 'new evidence directory was refused');
  const index = JSON.parse(readFileSync(join(s.to, 'INDEX.json'), 'utf8'));
  const summary = JSON.parse(run.stdout);
  assert.deepEqual(summary, { to: '(outside the repository)', files: index.files.length,
    missing: index.missing.map((entry: { file: string }) => entry.file) }, 'publication summary differs from index');
});

test('a failed publication restores the original directory and releases the lock', t => {
  const s = setUp();
  const parent = resolve(s.to, '..');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const env = inject(s, `const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(from) === 'next') throw Error('injected publication failure');
      return rename(from, to);
    };`);
  const run = freeze(s, env);
  assert.equal(run.status, 1, 'publication failure was accepted');
  assert.ok(run.stderr.includes('injected publication failure'), 'publication did not reach the rename');
  untouched(s);
  assert.equal(readFileSync(join(s.to, 'kept.txt'), 'utf8'), 'the evidence before the run\n');
  assert.ok(!readdirSync(parent).some(name => name.endsWith('.publish-lock') || name.startsWith('.freeze-')), 'staging data remained');
  assert.equal(freeze(s).status, 0, 'retry could not publish');
});

test('a failed restore keeps the previous directory available for recovery', t => {
  const s = setUp();
  const parent = resolve(s.to, '..');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const env = inject(s, `const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(from) === 'next' || path.basename(from) === 'previous') throw Error('injected restore failure');
      return rename(from, to);
    };`);
  const run = freeze(s, env);
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes('injected restore failure'), 'restore did not reach the rename');
  const backups = readdirSync(parent).filter(name => name.startsWith('.freeze-'));
  assert.equal(backups.length, 1, 'previous directory was removed');
  assert.equal(readFileSync(join(parent, backups[0]!, 'previous', 'kept.txt'), 'utf8'), 'the evidence before the run\n');
  assert.ok(!readdirSync(parent).some(name => name.endsWith('.publish-lock')), 'publication lock remained');
});

test('a short index write cannot replace the published directory', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.from, '..'), { recursive: true, force: true }));
  const env = inject(s, `const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, ...args) => write(file, path.basename(file) === 'INDEX.json' ? '' : data, ...args);`);
  const run = freeze(s, env);
  assert.equal(run.status, 1, 'empty index published');
  assert.match(run.stderr, /^Error: incomplete evidence index$/m, 'index failure not identified');
  untouched(s);
});

test('a failed first publication returns the rename error and releases the lock', t => {
  const s = setUp();
  const parent = resolve(s.to, '..');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  rmSync(s.to, { recursive: true });
  const env = inject(s, `const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(from) === 'next') throw Error('initial publication failed');
      return rename(from, to);
    };`);
  const run = freeze(s, env);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^Error: initial publication failed$/m, 'original rename error was replaced');
  assert.ok(!readdirSync(parent).some(name => name.endsWith('.publish-lock') || name.startsWith('.freeze-')),
    'failed first publication left staging files');
});

test('publication succeeds when its empty staging directory has already been removed', t => {
  const s = setUp();
  const parent = resolve(s.to, '..');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const env = inject(s, `const remove = fs.rmSync;
    fs.rmSync = (name, options) => {
      if (path.basename(name).startsWith('.freeze-')) {
        remove(name, { recursive: true });
        process.stderr.write('removed empty staging directory\\n');
      }
      return remove(name, options);
    };`);
  const run = freeze(s, env);
  assert.match(run.stderr, /^removed empty staging directory$/m, 'cleanup was never reached');
  assert.equal(run.status, 0, 'completed publication reported a cleanup failure');
  assert.ok(readdirSync(s.to).includes('INDEX.json'), 'published index missing');
});

for (const kind of ['missing', 'directory', 'empty'] as const) {
  test('the freeze names the required manifest when its source is ' + kind, t => {
    const s = setUp();
    t.after(() => rmSync(resolve(s.from, '..'), { recursive: true, force: true }));
    const filename = 'deployment-manifest.anvil.json';
    const path = join(s.from, filename);
    rmSync(path);
    if (kind === 'directory') mkdirSync(path);
    if (kind === 'empty') writeFileSync(path, '');
    const run = freeze(s);
    assert.equal(run.status, 1, 'invalid manifest published');
    const errors = run.stderr.split('\n').filter(line => line.startsWith('Error:'));
    assert.ok(errors.length === 1 && errors[0] === 'Error: ' + filename + ': missing or empty input',
      'manifest fault not identified');
    assert.ok(!run.stderr.includes(s.from), 'manifest diagnostic echoed its source');
    untouched(s);
  });
}

test('the index lists every published payload once with its network and source', t => {
  const s = setUp();
  t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
  const run = freeze(s);
  assert.equal(run.status, 0, 'valid evidence was refused');
  const index = JSON.parse(readFileSync(join(s.to, 'INDEX.json'), 'utf8')) as {
    files: { file: string; network: string; chainId: number; source: string }[];
  };
  const payloads = readdirSync(s.to).filter(name => name !== 'INDEX.json').sort();
  assert.ok(payloads.includes('forge-test-vv.txt'), 'forge transcript missing');
  assert.deepEqual(index.files.map(entry => entry.file).sort(), payloads, 'index differs from published files');
  for (const entry of index.files) {
    assert.ok(entry.network === 'local-anvil' && entry.chainId === 31337, 'index network differs');
    assert.ok(typeof entry.source === 'string' && entry.source.length > 0, 'index source missing');
  }
  assert.equal(index.files.find(entry => entry.file === 'forge-test-vv.txt')?.source, 'forge test -vv',
    'forge transcript source differs');
});

test('an input under a double-dot-prefixed directory keeps its repository-relative source', t => {
  const repo = resolve(import.meta.dirname, '../../..');
  const dir = mkdtempSync(join(repo, '..freeze-input-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = setUp([], dir);
  const run = freeze(s);
  assert.equal(run.status, 0, 'valid evidence was refused');
  const index = JSON.parse(readFileSync(join(s.to, 'INDEX.json'), 'utf8'));
  const name = 'deployment-manifest.anvil.json';
  const entry = index.files.find((file: { file: string }) => file.file === name);
  assert.ok(entry?.source === join(basename(dir), basename(s.from), name), 'repository source was hidden');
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

for (const [fault, command, message] of [
  ['whitespace output', "printf '  \\n'; exit 0", 'forge test -vv printed no results'],
  ['exit 7', "echo partial; exit 7", 'forge test -vv exited 7; nothing was frozen'],
  ['a signal', 'kill -TERM $$', 'forge test -vv exited without a status; nothing was frozen'],
]) {
  test('the full contract transcript refuses ' + fault, t => {
    const s = setUp();
    t.after(() => rmSync(resolve(s.to, '..'), { recursive: true, force: true }));
    const stub = join(s.bin, 'forge');
    const hook = 'if [ "$2" = "-vv" ]; then echo reached > "$CONTRACTS_DIR/checkpoint"; ' + command + '; fi';
    writeFileSync(stub, readFileSync(stub, 'utf8').replace('#!/bin/sh', () => '#!/bin/sh\n' + hook));
    const run = freeze(s);
    assert.equal(readFileSync(join(s.contracts, 'checkpoint'), 'utf8'), 'reached\n', 'full contract run was not reached');
    assert.equal(run.status, 1, 'incomplete contract transcript was published');
    assert.ok(run.stderr.split('\n').includes('Error: ' + message), 'contract failure was not identified');
    untouched(s);
  });
}

test('the repository parent is recorded as an external source', () => {
  const root = resolve(import.meta.dirname, '../../..');
  assert.equal(evidenceSource(root, resolve(root, '..')), '(outside the repository)', 'repository parent recorded as a source');
});
