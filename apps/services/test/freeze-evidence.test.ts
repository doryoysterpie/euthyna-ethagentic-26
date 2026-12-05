// scripts/freeze-evidence.ts against a stub forge on PATH and a small acceptance output: a run with
// a case not PASS, a forge failure, or a parity test not reported as passed is refused before the
// evidence directory is touched; a good run writes each file exactly as its source.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '..', 'scripts', 'freeze-evidence.ts');
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

function setUp(statuses: string[] = ['PASS', 'PASS']) {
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
  writeFileSync(join(from, 'acceptance-summary.json'), `${JSON.stringify({ summary: statuses.map((status, i) => ({ case: `T${i + 1}`, status })) })}\n`);
  writeFileSync(join(from, 'check-isolation.txt'), 'PASS isolation\n');
  const to = join(dir, 'evidence');
  mkdirSync(to);
  writeFileSync(join(to, 'kept.txt'), 'the evidence before the run\n');
  const contracts = join(dir, 'contracts');
  mkdirSync(contracts);
  return { bin, from, to, contracts };
}

function freeze(s: ReturnType<typeof setUp>, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, '--from', s.from, '--to', s.to], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, CONTRACTS_DIR: s.contracts, ...env },
    encoding: 'utf8',
  });
}

const untouched = (s: ReturnType<typeof setUp>) => assert.deepEqual(readdirSync(s.to), ['kept.txt'], 'the evidence directory was changed');

for (const [name, statuses, env, said] of [
  ['an acceptance run with a case not PASS', ['PASS', 'FAIL'], {}, /1 of 2 cases not PASS; nothing was frozen/],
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
  const r = spawnSync(process.execPath, [script, '--from', join(s.from, 'absent'), '--to', s.to], {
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
