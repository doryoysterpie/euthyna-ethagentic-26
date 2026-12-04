import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { privateKeyToAddress } from 'viem/accounts';
import { test } from 'node:test';

const servicesDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(servicesDir, '..', '..');

/** A directory laid out like a fresh clone: the script and the committed addresses file, and no docker/secrets/. */
function freshClone(): string {
  const root = mkdtempSync(join(tmpdir(), 'keys-'));
  mkdirSync(join(root, 'apps', 'services', 'scripts'), { recursive: true });
  mkdirSync(join(root, 'docker'));
  copyFileSync(join(servicesDir, 'scripts', 'generate-keys.ts'), join(root, 'apps', 'services', 'scripts', 'generate-keys.ts'));
  copyFileSync(join(repoRoot, 'docker', 'addresses.json'), join(root, 'docker', 'addresses.json'));
  symlinkSync(join(servicesDir, 'node_modules'), join(root, 'apps', 'services', 'node_modules'));
  return root;
}

const run = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(root, 'apps', 'services', 'scripts', 'generate-keys.ts'), ...args], { encoding: 'utf8' });

test('keys:generate on a fresh clone with no secrets succeeds without --force; a second run refuses and changes nothing', () => {
  const root = freshClone();
  try {
    const first = run(root);
    assert.equal(first.status, 0, first.stderr);
    const secrets = join(root, 'docker', 'secrets');
    assert.deepEqual(readdirSync(secrets).sort(), [
      'buyer-agent.env', 'payout-keys.host.env', 'provider-alpha.env', 'provider-beta.env', 'vault-release.env',
    ]);

    const before = readFileSync(join(secrets, 'vault-release.env'), 'utf8');
    const second = run(root);
    assert.equal(second.status, 1, 'a second run without --force must refuse');
    assert.match(second.stderr, /vault-release\.env/);
    assert.equal(readFileSync(join(secrets, 'vault-release.env'), 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs the script without waiting, so two runs overlap. `hold` pauses each run after its first check. */
const start = (root: string, hold: number) =>
  new Promise<{ status: number | null; stderr: string }>((done) => {
    const p = spawn(process.execPath, [join(root, 'apps', 'services', 'scripts', 'generate-keys.ts')], {
      env: { ...process.env, KEYS_GENERATE_HOLD_MS: String(hold) },
    });
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (status) => done({ status, stderr }));
  });

/** The keys in each secrets file, by variable name per file. */
function secretsOf(root: string): Record<string, Record<string, string>> {
  const dir = join(root, 'docker', 'secrets');
  return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.env')).map((f) => [
    f,
    Object.fromEntries(readFileSync(join(dir, f), 'utf8').trim().split('\n').map((l) => l.split('=') as [string, string])),
  ]));
}

test('two overlapping runs on a fresh clone give one complete set whose addresses match its keys, and one refusal', async () => {
  for (const hold of [0, 300]) {
    const root = freshClone();
    try {
      const results = await Promise.all([start(root, hold), start(root, hold)]);
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [0, 1], `hold ${hold}: ${results.map((r) => r.stderr).join(' | ')}`);
      assert.match(results.find((r) => r.status === 1)!.stderr, /^Refusing to overwrite existing key material/m);

      const s = secretsOf(root);
      assert.deepEqual(Object.keys(s).sort(), ['buyer-agent.env', 'payout-keys.host.env', 'provider-alpha.env', 'provider-beta.env', 'vault-release.env']);
      const a = JSON.parse(readFileSync(join(root, 'docker', 'addresses.json'), 'utf8'));
      const addr = (file: string, variable: string) => privateKeyToAddress(s[file]![variable] as `0x${string}`);
      assert.equal(a.bankAuthority, addr('vault-release.env', 'BANK_AUTHORITY_PRIVATE_KEY'), `hold ${hold}`);
      assert.equal(a.releaseAuthority, addr('vault-release.env', 'RELEASE_AUTHORITY_PRIVATE_KEY'), `hold ${hold}`);
      assert.equal(a.buyerAgent, addr('buyer-agent.env', 'BUYER_AGENT_PRIVATE_KEY'), `hold ${hold}`);
      assert.equal(a.providers.alpha.signer, addr('provider-alpha.env', 'PROVIDER_SIGNER_PRIVATE_KEY'), `hold ${hold}`);
      assert.equal(a.providers.beta.signer, addr('provider-beta.env', 'PROVIDER_SIGNER_PRIVATE_KEY'), `hold ${hold}`);
      assert.equal(a.providers.alpha.payout, addr('payout-keys.host.env', 'ALPHA_PAYOUT_PRIVATE_KEY'), `hold ${hold}`);
      assert.equal(a.providers.beta.payout, addr('payout-keys.host.env', 'BETA_PAYOUT_PRIVATE_KEY'), `hold ${hold}`);
      assert.ok(!readdirSync(join(root, 'docker', 'secrets')).some((f) => f.includes('lock')), `hold ${hold}: the lock was left behind`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
