import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { StrictJsonError } from '../src/chain/strict-json.ts';
import { verifiedStages } from '../scripts/sepolia-fork-replay.ts';

const report = (last: string) => JSON.stringify({ stage1: { status: 'PASS' }, stage2: { status: 'PASS' }, stage3: { status: last } });

test('fork verification requires a successful command and all live stages', () => {
  assert.throws(() => verifiedStages(1, report('PASS')), /verification command failed/);
  assert.throws(() => verifiedStages(null, report('PASS')), /verification command failed/);
  assert.throws(() => verifiedStages(0, ''), (error: unknown) => error instanceof StrictJsonError && error.kind === 'malformed', 'empty verification report must fail strict parsing');
  assert.throws(() => verifiedStages(0, report('CACHED')), /verification stage failed/);
  assert.throws(() => verifiedStages(0, '{}'), /verification stage failed/);
  assert.deepEqual(verifiedStages(0, report('PASS')), ['PASS', 'PASS', 'PASS']);
});

test('a rejected fork input leaves the output directory empty and omits the input from stderr', t => {
  const out = mkdtempSync(join(tmpdir(), 'rehearsal-refusal-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const input = 'invalid-fork-input-marker';
  const entry = fileURLToPath(new URL('../scripts/sepolia-rehearse.ts', import.meta.url));
  const run = spawnSync(process.execPath, [entry, '--replay', '--out', out],
    { env: { FORK_RPC_URL: input }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 1);
  assert.ok(!run.stderr.includes(input), 'fork refusal echoed its input');
  assert.equal(run.stderr.trim(), 'fork rehearsal failed');
  assert.deepEqual(readdirSync(out), [], 'fork refusal wrote output');
});
