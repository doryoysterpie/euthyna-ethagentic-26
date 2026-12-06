// Every service checks each private key it holds against its pinned address when it starts:
// vault-release the bank and release keys, each provider its signer key, the buyer its own key.
// A wrong key stops the process before it listens and before it opens its store.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { LAYOUT, ROLES, storePath, type Role } from '../src/roles.ts';

const main = join(import.meta.dirname, '..', 'src', 'main.ts');
const keys = {
  BANK_AUTHORITY_PRIVATE_KEY: generatePrivateKey(),
  RELEASE_AUTHORITY_PRIVATE_KEY: generatePrivateKey(),
  BUYER_AGENT_PRIVATE_KEY: generatePrivateKey(),
  alpha: generatePrivateKey(),
  beta: generatePrivateKey(),
};
const pinned = {
  bankAuthority: privateKeyToAddress(keys.BANK_AUTHORITY_PRIVATE_KEY),
  releaseAuthority: privateKeyToAddress(keys.RELEASE_AUTHORITY_PRIVATE_KEY),
  buyerAgent: privateKeyToAddress(keys.BUYER_AGENT_PRIVATE_KEY),
  providers: {
    alpha: { signer: privateKeyToAddress(keys.alpha), payout: privateKeyToAddress(generatePrivateKey()) },
    beta: { signer: privateKeyToAddress(keys.beta), payout: privateKeyToAddress(generatePrivateKey()) },
  },
};

/** The keys each role's secrets file holds. */
const held: Record<Role, Record<string, string>> = {
  'vault-release': { BANK_AUTHORITY_PRIVATE_KEY: keys.BANK_AUTHORITY_PRIVATE_KEY, RELEASE_AUTHORITY_PRIVATE_KEY: keys.RELEASE_AUTHORITY_PRIVATE_KEY },
  'buyer-agent': { BUYER_AGENT_PRIVATE_KEY: keys.BUYER_AGENT_PRIVATE_KEY },
  'provider-alpha': { PROVIDER_SIGNER_PRIVATE_KEY: keys.alpha },
  'provider-beta': { PROVIDER_SIGNER_PRIVATE_KEY: keys.beta },
};

/** Starts the role; resolves 'listening' (and stops it) or the exit code with stderr. */
function start(role: Role, env: Record<string, string>): Promise<{ outcome: 'listening' | number | null; stderr: string; storeCreated: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), 'startup-keys-'));
  mkdirSync(join(dir, 'data', LAYOUT[role].dir), { recursive: true });
  writeFileSync(join(dir, 'addresses.json'), JSON.stringify(pinned));
  return new Promise((ok) => {
    const child = spawn(process.execPath, [main], {
      env: {
        ...process.env,
        SERVICE_ROLE: role,
        PORT: '0',
        DATA_DIR: join(dir, 'data'),
        ADDRESSES_FILE: join(dir, 'addresses.json'),
        RECORD_CHAIN_ID: '31337',
        RECORD_VERIFYING_CONTRACT: privateKeyToAddress(generatePrivateKey()),
        ...env,
      },
    });
    let stderr = '';
    let listening = false;
    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.on('data', (d) => {
      if (!listening && String(d).includes('listening')) {
        listening = true;
        child.kill('SIGTERM');
      }
    });
    child.on('close', (code) => ok({ outcome: listening ? 'listening' : code, stderr, storeCreated: existsSync(storePath(join(dir, 'data'), role)) }));
  });
}

for (const role of ROLES) {
  test(`${role} starts with the keys that belong to its pinned addresses`, async () => {
    const r = await start(role, held[role]);
    assert.equal(r.outcome, 'listening', r.stderr);
  });
  for (const variable of Object.keys(held[role])) {
    test(`${role} with a ${variable} that is not its pinned address's key exits 1 before listening`, async () => {
      const r = await start(role, { ...held[role], [variable]: generatePrivateKey() });
      assert.equal(r.outcome, 1, r.stderr);
      assert.match(r.stderr, new RegExp(`${variable} does not belong to the pinned address`));
      assert.equal(r.storeCreated, false, 'the store was created before the key was checked');
    });
  }
}
