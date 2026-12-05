import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'acceptance.ts'), '--stages', 'foundry', '--out', join(dir, 'out')], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8',
  });
  assert.equal(r.status, 1, 'failed contract command');
  assert.match(r.stdout, /contract tests exited 7/);
  assert.doesNotMatch(r.stdout + r.stderr, /private-marker/);
});
