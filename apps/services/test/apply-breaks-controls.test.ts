// A control is a break-index entry whose patch is harmless: its tests must still pass. apply-breaks
// counts a passing control as correct, fails the run on a control that a test catches (the test is
// over-sensitive), refuses a control that gives no reason, and still fails the run on a real break
// that passes. Each case runs the script itself on a small repository made for the test.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SERVICES = resolve(import.meta.dirname, '..');
const REASON = 'only a comment changes';
// The script runs `node --test`, so the test runner's own variable must not reach it.
const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
const env = { ...inherited, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

type Entry = { id: string; patch: 'harmless' | 'breaking'; tests?: string; [member: string]: unknown };

function applyBreaks(entries: readonly Entry[], ...ids: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'apply-breaks-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, env, encoding: 'utf8' });
    const services = join(root, 'apps', 'services');
    const breaks = join(root, 'artifacts', 'evidence', 'breaks');
    for (const d of [join(services, 'scripts'), join(services, 'src', 'chain'), breaks]) mkdirSync(d, { recursive: true });
    for (const f of ['scripts/apply-breaks.ts', 'src/chain/strict-json.ts']) copyFileSync(join(SERVICES, f), join(services, f));
    writeFileSync(join(services, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(services, 'value.js'), '// one\nexport const value = 1;\n');
    writeFileSync(join(services, 'value.test.js'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { value } from './value.js';\ntest('value', () => assert.equal(value, 1));\n");
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'code');
    const head = git('rev-parse', 'HEAD').trim();
    const patchOf = (text: string) => {
      writeFileSync(join(services, 'value.js'), text);
      const diff = git('diff');
      git('checkout', '-q', '--', '.');
      return diff;
    };
    const patches = { harmless: patchOf('// uno\nexport const value = 1;\n'), breaking: patchOf('// one\nexport const value = 2;\n') };
    for (const [name, text] of Object.entries(patches)) writeFileSync(join(breaks, `${name}.patch`), text);
    const index = {
      head,
      cwd: 'apps/services',
      breaks: entries.map(({ tests = 'value', patch, ...e }) => ({ label: e.id, patch: `${patch}.patch`, files: ['apps/services/value.js'], cmd: ['node', '--test', `--test-name-pattern=${tests}`, 'value.test.js'], ...e })),
    };
    writeFileSync(join(breaks, 'index.json'), JSON.stringify(index));
    git('add', '.');
    git('commit', '-q', '-m', 'index');
    const r = spawnSync(process.execPath, [join(services, 'scripts', 'apply-breaks.ts'), ...ids], { env, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, results: r.stdout.split('\n').map((l) => l.split('\t')).filter((c) => c.length === 6).map((c) => [c[0], c[4]]) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const REAL: Entry = { id: 'B1', patch: 'breaking' };
const CONTROL: Entry = { id: 'C1', patch: 'harmless', control: true, reason: REASON };

test('a control that passes is counted as correct, and the report gives the number of controls and names each', () => {
  const r = applyBreaks([REAL, CONTROL, { ...CONTROL, id: 'C2' }]);
  assert.deepEqual(r.results, [['B1', 'CAUGHT'], ['C1', 'CONTROL PASSED'], ['C2', 'CONTROL PASSED']], r.stdout + r.stderr);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(r.stdout.endsWith(`breaks: 1 run, 1 caught\ncontrols: 2 run, 2 passed\ncontrol C1: ${REASON}\ncontrol C2: ${REASON}\n`), r.stdout);
});

test('a control that a test catches fails the run and is reported as over-sensitive', () => {
  const r = applyBreaks([REAL, { ...CONTROL, patch: 'breaking' }]);
  assert.deepEqual(r.results, [['B1', 'CAUGHT'], ['C1', 'CONTROL OVER-SENSITIVE']], r.stdout + r.stderr);
  assert.equal(r.status, 1, r.stdout);
  assert.ok(r.stdout.endsWith(`breaks: 1 run, 1 caught\ncontrols: 1 run, 0 passed\ncontrol C1: ${REASON}\n`), r.stdout);
});

test('a control whose command runs no test has not passed, and fails the run', () => {
  const r = applyBreaks([REAL, { ...CONTROL, tests: 'no such test' }]);
  assert.deepEqual(r.results, [['B1', 'CAUGHT'], ['C1', 'CONTROL NOT PASSED']], r.stdout + r.stderr);
  assert.equal(r.status, 1, r.stdout);
});

test('a real break that passes still fails the run', () => {
  const r = applyBreaks([{ ...REAL, patch: 'harmless' }, CONTROL]);
  assert.deepEqual(r.results, [['B1', 'NOT CAUGHT'], ['C1', 'CONTROL PASSED']], r.stdout + r.stderr);
  assert.equal(r.status, 1, r.stdout);
});

for (const [what, members] of [
  ['no reason', { reason: undefined }],
  ['an empty reason', { reason: '' }],
  ['a blank reason', { reason: '  ' }],
  ['a reason of two lines', { reason: 'one\ntwo' }],
  ['a reason that is not text', { reason: 1 }],
  ['a flag other than true', { control: 'yes' }],
] as const) {
  test(`a control with ${what} is refused before anything is applied, even when another break is selected`, () => {
    const r = applyBreaks([REAL, { ...CONTROL, ...members }], 'B1');
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'apply-breaks: C1 is marked as a control without "control": true and a one-line reason\n');
  });
}
