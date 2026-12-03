import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
