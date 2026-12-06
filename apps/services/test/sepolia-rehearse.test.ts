// scripts/sepolia-rehearse.ts without a chain: what it is given is checked before it writes anything,
// and when the RPC fails, neither the console nor summary.json holds the RPC URL, its key-bearing
// path, or a private key. The RPC here is a closed local port; nothing leaves the machine.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';

const script = resolve(import.meta.dirname, '..', 'scripts', 'sepolia-rehearse.ts');
function assertRedacted(lower: string, markers: string[]) {
  for (const secret of markers) assert.ok(!lower.includes(secret.toLowerCase()), 'private input reached the output');
}

test('a redaction assertion names only the failed check', () => {
  assert.throws(() => assertRedacted('fixture-marker', ['fixture-marker']),
    (error: Error) => error.message === 'private input reached the output', 'redaction failure repeated the input');
});

const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['FORK_RPC_URL', 'SEPOLIA_RPC_URL', 'DEPLOYER_PRIVATE_KEY', 'RELAYER_PRIVATE_KEY'].includes(k)));

function outDir() {
  const out = join(mkdtempSync(join(tmpdir(), 'sepolia-rehearse-')), 'out');
  mkdirSync(out);
  writeFileSync(join(out, 'kept.txt'), 'an earlier run\n');
  return out;
}
const rehearse = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [script, ...args], { env: { ...clean, ...env }, encoding: 'utf8', timeout: 120_000 });

test('fork mode without FORK_RPC_URL: exit 1, nothing run, the output directory untouched', () => {
  const out = outDir();
  const r = rehearse(['--out', out], {});
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('FORK_RPC_URL required in fork mode; nothing was run'), 'missing fork refusal');
  assert.deepEqual(readdirSync(out), ['kept.txt']);
});

test('live mode with a malformed key: exit 1, the key not repeated, the output directory untouched', () => {
  const out = outDir();
  const bad = `0x${'7'.repeat(63)}`;
  const r = rehearse(['--live', '--out', out], { SEPOLIA_RPC_URL: 'http://127.0.0.1:9', DEPLOYER_PRIVATE_KEY: bad, RELAYER_PRIVATE_KEY: generatePrivateKey() });
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('DEPLOYER_PRIVATE_KEY must be 0x and 64 hexadecimal digits; nothing was run'), 'missing malformed key refusal');
  assert.ok(!(r.stdout + r.stderr).includes(bad.slice(2)), 'the key was repeated');
  assert.deepEqual(readdirSync(out), ['kept.txt']);
});

test('live mode whose RPC fails: exit 1, and no URL, key-bearing path or key in the console or summary.json', () => {
  const out = outDir();
  const pathKey = 'k3yInThePath0123456789';
  const url = `http://127.0.0.1:9/v2/${pathKey}`;
  const deployer = generatePrivateKey();
  const relayer = generatePrivateKey();
  const r = rehearse(['--live', '--out', out], { SEPOLIA_RPC_URL: url, DEPLOYER_PRIVATE_KEY: deployer, RELAYER_PRIVATE_KEY: relayer });
  assert.equal(r.status, 1);
  const summary = readFileSync(join(out, 'summary.json'), 'utf8');
  const steps = (JSON.parse(summary) as { steps: { step: string; ok: boolean }[] }).steps;
  assert.deepEqual(steps.map((s) => [s.step, s.ok]), [['run', false]]);
  for (const text of [r.stdout, r.stderr, summary]) {
    const lower = text.toLowerCase();
    assertRedacted(lower, ['127.0.0.1:9', pathKey, deployer.slice(2), relayer.slice(2)]);
  }
});
