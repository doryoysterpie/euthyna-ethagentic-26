// Generates the five role keys and the two payout addresses for local runs.
//
// Each service gets one secrets file under docker/secrets/ holding only its own keys.
// The payout keys go to a host-only file that no container mounts.
// Public addresses are written to docker/addresses.json, which is committed.
// Private keys are never printed. Existing files are kept unless --force is given.

import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const secretsDir = join(repoRoot, 'docker', 'secrets');
const addressesFile = join(repoRoot, 'docker', 'addresses.json');
const force = process.argv.includes('--force');

interface Key {
  readonly variable: string;
  readonly privateKey: Hex;
  readonly address: Hex;
}

function newKey(variable: string): Key {
  const privateKey = generatePrivateKey();
  return { variable, privateKey, address: privateKeyToAddress(privateKey) };
}

const bankAuthority = newKey('BANK_AUTHORITY_PRIVATE_KEY');
const releaseAuthority = newKey('RELEASE_AUTHORITY_PRIVATE_KEY');
const buyerAgent = newKey('BUYER_AGENT_PRIVATE_KEY');
const alphaSigner = newKey('PROVIDER_SIGNER_PRIVATE_KEY');
const betaSigner = newKey('PROVIDER_SIGNER_PRIVATE_KEY');
const alphaPayout = newKey('ALPHA_PAYOUT_PRIVATE_KEY');
const betaPayout = newKey('BETA_PAYOUT_PRIVATE_KEY');

const files: ReadonlyArray<{ name: string; keys: readonly Key[] }> = [
  { name: 'vault-release.env', keys: [bankAuthority, releaseAuthority] },
  { name: 'buyer-agent.env', keys: [buyerAgent] },
  { name: 'provider-alpha.env', keys: [alphaSigner] },
  { name: 'provider-beta.env', keys: [betaSigner] },
  { name: 'payout-keys.host.env', keys: [alphaPayout, betaPayout] },
];

const existing = [...files.map((f) => join(secretsDir, f.name)), addressesFile].filter((p) => existsSync(p));
if (existing.length > 0 && !force) {
  console.error('Refusing to overwrite existing key material; pass --force to replace it:');
  for (const p of existing) console.error(`  ${p}`);
  process.exit(1);
}

mkdirSync(secretsDir, { recursive: true });
for (const { name, keys } of files) {
  const path = join(secretsDir, name);
  writeFileSync(path, keys.map((k) => `${k.variable}=${k.privateKey}\n`).join(''), { mode: 0o600 });
  chmodSync(path, 0o600);
}

const addresses = {
  bankAuthority: bankAuthority.address,
  releaseAuthority: releaseAuthority.address,
  buyerAgent: buyerAgent.address,
  providers: {
    alpha: { signer: alphaSigner.address, payout: alphaPayout.address },
    beta: { signer: betaSigner.address, payout: betaPayout.address },
  },
};
writeFileSync(addressesFile, `${JSON.stringify(addresses, null, 2)}\n`);

console.log(`Wrote ${files.length} secrets files to ${secretsDir} (mode 0600).`);
console.log(`Wrote public addresses to ${addressesFile}:`);
console.log(JSON.stringify(addresses, null, 2));
