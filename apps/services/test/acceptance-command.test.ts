import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('matching contract test lines from a failed command cannot pass acceptance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acceptance-command-'));
  const names = ['FeeMismatch', 'RecipientMismatch', 'OrderBindingMismatch', 'QuoteExpired', 'MandateExpired', 'OrderAlreadySettled'];
  writeFileSync(join(dir, 'forge'), [
    '#!/bin/sh', ...names.map((name) => `echo '[PASS] test${name}()'`),
    'echo private-marker >&2', 'exit 7',
  ].join('\n'), { mode: 0o700 });
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'foundry', '--out', join(dir, 'out')], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8',
  });
  assert.equal(r.status, 1, 'failed contract command');
  assert.match(r.stdout, /contract tests exited 7/);
  assert.doesNotMatch(r.stdout + r.stderr, /private-marker/);
});


test('a stage subset requires explicit partial mode before writing any output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stages-'));
  writeFileSync(join(dir, 'forge'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const out = join(dir, 'results');
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/acceptance.ts'), '--stages', 'foundry', '--out', out], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /use --partial with a stage subset/);
  assert.ok(!existsSync(out), 'refusal created output');
});

test('a case needs every named part, even when the observed parts passed', async () => {
  const { caseStatus } = await import('../scripts/acceptance-parts.ts');
  const expected = [{ stage: 'services', part: 'one' }, { stage: 'containers', part: 'two' }];
  const all = new Set(['services', 'containers']);
  assert.equal(caseStatus(expected, [], all), 'NOT RUN');
  assert.equal(caseStatus(expected, [{ part: 'one', ok: true }, { part: 'one', ok: true }], all), 'FAIL');
  assert.equal(caseStatus(expected, [{ part: 'one', ok: true }], all), 'FAIL');
  assert.equal(caseStatus(expected, [{ part: 'one', ok: true }], new Set(['services'])), 'PARTIAL');
  assert.equal(caseStatus(expected, expected.map(p => ({ ...p, ok: true })), all), 'PASS');
});

test('image tags distinguish simultaneous projects', async () => {
  const { imageFor } = await import('../scripts/acceptance-parts.ts');
  assert.notEqual(imageFor('run-a'), imageFor('run-b'), 'project images collide');
});

test('the isolation matcher recognizes each key, clock and mount refusal', async () => {
  const { keyIsolationLine } = await import('../scripts/acceptance-parts.ts');
  for (const line of [
    'buyer-agent holds unexpected key names', 'buyer-agent: listing its key names failed or printed nothing',
    'buyer-agent sets TEST_CLOCK_OFFSET_SECONDS, or the check failed: []',
    'buyer-agent mounted secret check failed', 'buyer-agent deployer or relayer key check failed',
  ]) assert.ok(keyIsolationLine(line), 'missing isolation refusal');
});

test('a complete run requires every case to pass', async () => {
  const { completed } = await import('../scripts/acceptance-parts.ts');
  assert.equal(completed(['PASS', 'NOT RUN']), false, 'accepted a missing case');
  assert.equal(completed(['PASS', 'PARTIAL']), false, 'accepted an incomplete case');
  assert.equal(completed(['FAIL', 'PASS']), false);
  assert.equal(completed([]), false);
  assert.equal(completed(['PASS', 'PASS']), true);
});

test('a successful partial run prints only a partial summary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-'));
  const names = ['FeeMismatch', 'RecipientMismatch', 'OrderBindingMismatch', 'QuoteExpired', 'MandateExpired', 'OrderAlreadySettled'];
  writeFileSync(join(dir, 'forge'), ['#!/bin/sh', ...names.map(name => `echo '[PASS] test${name}()'`)].join('\n'), { mode: 0o700 });
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'foundry', '--out', join(dir, 'out')], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^partial stages: foundry/m);
  assert.doesNotMatch(r.stdout, /^acceptance:/m);
});
