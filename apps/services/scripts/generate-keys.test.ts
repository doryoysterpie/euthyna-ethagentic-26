import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const servicesDir = resolve(import.meta.dirname, '..');
const SET = ['addresses.json', 'buyer-agent.env', 'generation', 'payout-keys.host.env', 'provider-alpha.env', 'provider-beta.env', 'vault-release.env'];

/** A directory laid out like a fresh clone: the script, the committed link docker/addresses.json, and no docker/secrets/. */
function freshClone(): string {
  const root = mkdtempSync(join(tmpdir(), 'keys-'));
  mkdirSync(join(root, 'apps', 'services', 'scripts'), { recursive: true });
  mkdirSync(join(root, 'docker'));
  copyFileSync(join(servicesDir, 'scripts', 'generate-keys.ts'), join(root, 'apps', 'services', 'scripts', 'generate-keys.ts'));
  symlinkSync('secrets/addresses.json', join(root, 'docker', 'addresses.json'));
  symlinkSync(join(servicesDir, 'node_modules'), join(root, 'apps', 'services', 'node_modules'));
  return root;
}

const script = (root: string) => join(root, 'apps', 'services', 'scripts', 'generate-keys.ts');
const run = (root: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [script(root), ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const runAsync = (root: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
  new Promise<{ status: number | null; signal: string | null; stdout: string; stderr: string }>((ok) => {
    const child = spawn(process.execPath, [script(root), ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status, signal) => ok({ status, signal, stdout, stderr }));
  });

const secrets = (root: string) => join(root, 'docker', 'secrets');
const snapshot = (root: string) => Object.fromEntries(SET.map((f) => [f, readFileSync(join(secrets(root), f), 'utf8')]));
const leftovers = (root: string) => readdirSync(join(root, 'docker')).filter((f) => f.startsWith('.secrets-'));

/** The addresses a successful run printed after its summary line. */
const printed = (stdout: string) => JSON.parse(stdout.slice(stdout.indexOf('{')));

/** The set is complete: exactly the seven files, secrets at mode 0600, a generation, and every address is its key's address. */
function assertCompleteSet(root: string): void {
  assert.deepEqual(readdirSync(secrets(root)).sort(), SET);
  assert.match(readFileSync(join(secrets(root), 'generation'), 'utf8'), /^[1-9][0-9]* [0-9a-f]{16}\n$/);
  const keys: Record<string, Hex> = {};
  for (const f of SET.filter((n) => n.endsWith('.env'))) {
    assert.equal(statSync(join(secrets(root), f)).mode & 0o777, 0o600, `${f} mode`);
    for (const line of readFileSync(join(secrets(root), f), 'utf8').trim().split('\n')) {
      const [variable, value] = line.split('=') as [string, Hex];
      keys[`${f}:${variable}`] = value;
    }
  }
  const a = JSON.parse(readFileSync(join(root, 'docker', 'addresses.json'), 'utf8'));
  const pairs: Array<[string, string]> = [
    ['vault-release.env:BANK_AUTHORITY_PRIVATE_KEY', a.bankAuthority],
    ['vault-release.env:RELEASE_AUTHORITY_PRIVATE_KEY', a.releaseAuthority],
    ['buyer-agent.env:BUYER_AGENT_PRIVATE_KEY', a.buyerAgent],
    ['provider-alpha.env:PROVIDER_SIGNER_PRIVATE_KEY', a.providers.alpha.signer],
    ['provider-beta.env:PROVIDER_SIGNER_PRIVATE_KEY', a.providers.beta.signer],
    ['payout-keys.host.env:ALPHA_PAYOUT_PRIVATE_KEY', a.providers.alpha.payout],
    ['payout-keys.host.env:BETA_PAYOUT_PRIVATE_KEY', a.providers.beta.payout],
  ];
  assert.equal(Object.keys(keys).length, pairs.length, 'unexpected key lines');
  for (const [k, address] of pairs) {
    assert.ok(keys[k], `${k} missing`);
    assert.equal(privateKeyToAddress(keys[k]!), address, `${k} does not belong to its listed address`);
  }
}

/** A run stopped at any point leaves no set or a complete one. */
function assertNoSetOrComplete(root: string): 'none' | 'complete' {
  if (!existsSync(secrets(root))) return 'none';
  assertCompleteSet(root);
  return 'complete';
}

test('a fresh clone: one run publishes a complete set; a second run without --force refuses and changes nothing', () => {
  const root = freshClone();
  try {
    const first = run(root);
    assert.equal(first.status, 0, first.stderr);
    assertCompleteSet(root);
    const before = snapshot(root);
    const second = run(root);
    assert.equal(second.status, 1, 'a second run without --force must refuse');
    assert.match(second.stderr, /already exists; pass --force/);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(leftovers(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('two simultaneous runs on a fresh clone: one set, one refusal, every address matches its key', async () => {
  const root = freshClone();
  try {
    // Each run writes its whole set, then holds before publishing, so both reach the rename.
    const env = { KEYS_GENERATE_HOLD_MS: '1500' };
    const out = await Promise.all([runAsync(root, [], env), runAsync(root, [], env)]);
    assert.deepEqual(out.map((o) => o.status).sort(), [0, 1], out.map((o) => o.stderr).join('\n'));
    assert.match(out.find((o) => o.status === 1)!.stderr, /another run published a set after this run started at no set/);
    assertCompleteSet(root);
    assert.deepEqual(JSON.parse(readFileSync(join(secrets(root), 'addresses.json'), 'utf8')), printed(out.find((o) => o.status === 0)!.stdout));
    assert.deepEqual(leftovers(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const step of ['written-one', 'written-all']) {
  test(`a run killed at ${step} on a fresh clone leaves no set, and the next run publishes one`, () => {
    const root = freshClone();
    try {
      const killed = run(root, [], { KEYS_GENERATE_STOP_AT: step });
      assert.equal(killed.signal, 'SIGKILL');
      assert.equal(assertNoSetOrComplete(root), 'none');
      const next = run(root);
      assert.equal(next.status, 0, next.stderr);
      assertCompleteSet(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const step of ['written-one', 'written-all', 'moved-aside']) {
  test(`a --force run killed at ${step} over an existing set leaves no set or a complete one, and the next --force run publishes one`, () => {
    const root = freshClone();
    try {
      assert.equal(run(root).status, 0);
      const before = snapshot(root);
      const killed = run(root, ['--force'], { KEYS_GENERATE_STOP_AT: step });
      assert.equal(killed.signal, 'SIGKILL');
      const state = assertNoSetOrComplete(root);
      if (step === 'moved-aside') assert.equal(state, 'none');
      else assert.deepEqual(snapshot(root), before, 'a run killed before publishing changed the set');
      const next = run(root, ['--force']);
      assert.equal(next.status, 0, next.stderr);
      assertCompleteSet(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const holds of [[1500, 1500], [300, 1500], [1500, 300]]) {
  test(`two overlapping --force runs held ${holds[0]} ms and ${holds[1]} ms over an existing set: one success, one refusal, the winner's set published`, async () => {
    const root = freshClone();
    try {
      assert.equal(run(root).status, 0);
      const before = snapshot(root);
      const out = await Promise.all(holds.map((h) => runAsync(root, ['--force'], { KEYS_GENERATE_HOLD_MS: String(h) })));
      const report = out.map((o) => `${o.status} ${o.stderr}`).join('\n');
      assert.deepEqual(out.map((o) => o.status).sort(), [0, 1], report);
      const winner = out.find((o) => o.status === 0)!;
      const loser = out.find((o) => o.status === 1)!;
      assert.match(loser.stderr, /another run published (a set|generation 2 [0-9a-f]{16}) after this run started at generation 1 [0-9a-f]{16}/);
      assertCompleteSet(root);
      assert.notDeepEqual(snapshot(root), before, 'the old set is still in place');
      assert.deepEqual(JSON.parse(readFileSync(join(secrets(root), 'addresses.json'), 'utf8')), printed(winner.stdout));
      assert.match(readFileSync(join(secrets(root), 'generation'), 'utf8'), /^2 /);
      assert.deepEqual(leftovers(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
