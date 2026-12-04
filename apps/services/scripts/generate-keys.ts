// Generates the five role keys and the two payout addresses for local runs.
//
// The key set is one directory, docker/secrets/: one secrets file per service holding only its own
// keys, a host-only payout file that no container mounts, and addresses.json with the public
// addresses. docker/addresses.json is a committed link to docker/secrets/addresses.json.
// Private keys are never printed.
//
// The whole set is written into a fresh directory docker/.secrets-new-* on the same filesystem,
// then published with one rename onto docker/secrets. A rename onto a directory that holds files
// fails, and that failure is the refusal: without --force an existing set is never touched. With
// --force the existing set is first renamed aside to docker/.secrets-old-*, the new set is renamed
// in, and the old one is removed. A run stopped at any point leaves docker/secrets either absent or
// complete. No lock is taken.
//
// Test hooks: KEYS_GENERATE_HOLD_MS pauses after the set is written and before it is published;
// KEYS_GENERATE_STOP_AT=<step> stops the process with SIGKILL at that step (written-one,
// written-all, moved-aside).

import { closeSync, fsyncSync, mkdtempSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const dockerDir = join(repoRoot, 'docker');
const setDir = join(dockerDir, 'secrets');
const force = process.argv.includes('--force');

function stopAt(step: string): void {
  if (process.env.KEYS_GENERATE_STOP_AT === step) process.kill(process.pid, 'SIGKILL');
}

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

const secretsFiles: ReadonlyArray<{ name: string; keys: readonly Key[] }> = [
  { name: 'vault-release.env', keys: [bankAuthority, releaseAuthority] },
  { name: 'buyer-agent.env', keys: [buyerAgent] },
  { name: 'provider-alpha.env', keys: [alphaSigner] },
  { name: 'provider-beta.env', keys: [betaSigner] },
  { name: 'payout-keys.host.env', keys: [alphaPayout, betaPayout] },
];

const addresses = {
  bankAuthority: bankAuthority.address,
  releaseAuthority: releaseAuthority.address,
  buyerAgent: buyerAgent.address,
  providers: {
    alpha: { signer: alphaSigner.address, payout: alphaPayout.address },
    beta: { signer: betaSigner.address, payout: betaPayout.address },
  },
};

/** Creates the file exclusively, writes it and flushes it to disk. */
function writeNew(path: string, text: string, mode: number): void {
  const fd = openSync(path, 'wx', mode);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fsyncDir(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const refused = (err: unknown) => ['ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code ?? '');

// 1. The whole set, in a directory of its own (mkdtemp creates it with mode 0700).
const staging = mkdtempSync(join(dockerDir, '.secrets-new-'));
try {
  for (const { name, keys } of secretsFiles) {
    writeNew(join(staging, name), keys.map((k) => `${k.variable}=${k.privateKey}\n`).join(''), 0o600);
    stopAt('written-one');
  }
  writeNew(join(staging, 'addresses.json'), `${JSON.stringify(addresses, null, 2)}\n`, 0o644);
  fsyncDir(staging);
  stopAt('written-all');

  const hold = Number(process.env.KEYS_GENERATE_HOLD_MS ?? 0);
  if (hold > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold);

  // 2. Publish with one rename.
  let aside: string | undefined;
  if (force) {
    aside = mkdtempSync(join(dockerDir, '.secrets-old-'));
    try {
      renameSync(setDir, join(aside, 'set'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    stopAt('moved-aside');
  }
  try {
    renameSync(staging, setDir);
  } catch (err) {
    if (!refused(err)) throw err;
    console.error(`Refusing to replace the key set in ${setDir}: ${force ? 'another run published a set first' : 'it already exists; pass --force to replace it'}.`);
    process.exitCode = 1;
  }
  fsyncDir(dockerDir);
  if (aside !== undefined) rmSync(aside, { recursive: true, force: true });
} finally {
  rmSync(staging, { recursive: true, force: true });
}

if (process.exitCode !== 1) {
  console.log(`Wrote the key set to ${setDir}: ${secretsFiles.length} secrets files (mode 0600) and addresses.json.`);
  console.log(JSON.stringify(addresses, null, 2));
}
