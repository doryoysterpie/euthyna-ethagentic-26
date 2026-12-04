// Generates the five role keys and the two payout addresses for local runs.
//
// Each service gets one secrets file under docker/secrets/ holding only its own keys.
// The payout keys go to a host-only file that no container mounts.
// Public addresses are written to docker/addresses.json, which is committed.
// Private keys are never printed. Existing secrets files are kept unless --force is given.
// Runs are serialized by an exclusive lock file in docker/secrets/; the existence check is made
// again under the lock, and without --force each secrets file is created exclusively, so two runs
// on a fresh clone give one complete set and one refusal. addresses.json is written last, through
// a temporary file renamed into place. KEYS_GENERATE_HOLD_MS pauses after the first check, for the
// overlapping-runs test.

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

const paths = files.map((f) => join(secretsDir, f.name));
function refuseIfExisting(): void {
  const existing = paths.filter((p) => existsSync(p));
  if (existing.length > 0 && !force) {
    console.error('Refusing to overwrite existing key material; pass --force to replace it:');
    for (const p of existing) console.error(`  ${p}`);
    process.exit(1);
  }
}

refuseIfExisting();
const hold = Number(process.env.KEYS_GENERATE_HOLD_MS ?? 0);
if (hold > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold);

mkdirSync(secretsDir, { recursive: true });
const lockPath = join(secretsDir, '.keys-generate.lock');

/** Takes the lock, waiting up to 30 s for another run; a lock whose process has exited is taken over. */
function lock(): void {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const holder = Number(readFileSync(lockPath, 'utf8') || 0);
    let alive = holder > 0;
    try {
      if (alive) process.kill(holder, 0);
    } catch {
      alive = false;
    }
    if (!alive && holder > 0) rmSync(lockPath, { force: true });
    else if (Date.now() > deadline) throw new Error(`another keys:generate holds ${lockPath}`);
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

lock();
process.on('exit', () => rmSync(lockPath, { force: true }));
refuseIfExisting();
for (const { name, keys } of files) {
  const path = join(secretsDir, name);
  writeFileSync(path, keys.map((k) => `${k.variable}=${k.privateKey}\n`).join(''), { mode: 0o600, flag: force ? 'w' : 'wx' });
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
writeFileSync(`${addressesFile}.tmp`, `${JSON.stringify(addresses, null, 2)}\n`);
renameSync(`${addressesFile}.tmp`, addressesFile);

console.log(`Wrote ${files.length} secrets files to ${secretsDir} (mode 0600).`);
console.log(`Wrote public addresses to ${addressesFile}:`);
console.log(JSON.stringify(addresses, null, 2));
