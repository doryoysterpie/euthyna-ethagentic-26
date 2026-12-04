// Generates the five role keys and the two payout addresses for local runs.
//
// The key set is one directory, docker/secrets/: one secrets file per service holding only its own
// keys, a host-only payout file that no container mounts, and addresses.json with the public
// addresses. docker/addresses.json is a committed link to docker/secrets/addresses.json.
// Private keys are never printed.
//
// Generations: every set holds a file docker/secrets/generation with a counter and a random tag.
// A run reads the published generation when it starts, before generating any key, and may replace
// only that generation.
//
// The whole set is written into a fresh directory docker/.secrets-new-* on the same filesystem,
// then published with one rename onto docker/secrets. A rename onto a directory that holds files
// fails, so a run that started with no set refuses if another run published one first. Without
// --force a run refuses when a set exists at its start. With --force the existing set is renamed
// aside to docker/.secrets-old-*; a rename of a path that no longer exists fails, so of the runs
// that reach this step at once exactly one moves the set. That run then compares the generation of
// the set it moved with the generation it read at its start. If they differ, another run published
// in between: it puts that set back, refuses and exits 1. If they match, it renames the new set in
// and removes the old one. A run stopped at any point leaves docker/secrets either absent or
// complete.
//
// Test hooks: KEYS_GENERATE_HOLD_MS pauses after the set is written and before it is published;
// KEYS_GENERATE_STOP_AT=<step> stops the process with SIGKILL at that step (written-one,
// written-all, moved-aside).

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const dockerDir = join(repoRoot, 'docker');
const setDir = join(dockerDir, 'secrets');
const force = process.argv.includes('--force');

/** The generation of the set in `dir`: undefined when there is no set, '' when the set has no generation file. */
function generationOf(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  try {
    return readFileSync(join(dir, 'generation'), 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

// Read before any key is generated: the one generation this run may replace.
const observed = generationOf(setDir);
const generation = `${(Number.parseInt(observed ?? '', 10) || 0) + 1} ${randomBytes(8).toString('hex')}`;
const describe = (g: string | undefined) => (g === undefined ? 'no set' : g === '' ? 'a set with no generation' : `generation ${g}`);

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

const code = (err: unknown) => (err as NodeJS.ErrnoException).code ?? '';
const occupied = (err: unknown) => ['ENOTEMPTY', 'EEXIST'].includes(code(err));
const changed = `another run published a set after this run started at ${describe(observed)}`;

function refuse(reason: string): void {
  console.error(`Refusing to replace the key set in ${setDir}: ${reason}.`);
  process.exitCode = 1;
}

/** Renames the new set onto docker/secrets; refuses if a set is already there. */
function renameIn(): void {
  try {
    renameSync(staging, setDir);
  } catch (err) {
    if (!occupied(err)) throw err;
    refuse(changed);
  }
}

// 1. The whole set, in a directory of its own (mkdtemp creates it with mode 0700).
const staging = mkdtempSync(join(dockerDir, '.secrets-new-'));
try {
  for (const { name, keys } of secretsFiles) {
    writeNew(join(staging, name), keys.map((k) => `${k.variable}=${k.privateKey}\n`).join(''), 0o600);
    stopAt('written-one');
  }
  writeNew(join(staging, 'addresses.json'), `${JSON.stringify(addresses, null, 2)}\n`, 0o644);
  writeNew(join(staging, 'generation'), `${generation}\n`, 0o644);
  fsyncDir(staging);
  stopAt('written-all');

  const hold = Number(process.env.KEYS_GENERATE_HOLD_MS ?? 0);
  if (hold > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold);

  // 2. Publish, conditional on the generation read at the start.
  if (observed !== undefined && !force) refuse('it already exists; pass --force to replace it');
  else if (observed === undefined) renameIn();
  else {
    const aside = mkdtempSync(join(dockerDir, '.secrets-old-'));
    const old = join(aside, 'set');
    let moved = true;
    try {
      renameSync(setDir, old);
    } catch (err) {
      if (code(err) !== 'ENOENT') throw err;
      moved = false;
      refuse(changed);
    }
    if (moved) {
      stopAt('moved-aside');
      const found = generationOf(old);
      if (found !== observed) {
        refuse(`another run published ${describe(found)} after this run started at ${describe(observed)}`);
        try {
          renameSync(old, setDir);
        } catch (err) {
          if (!occupied(err)) throw err;
        }
      } else renameIn();
    }
    fsyncDir(dockerDir);
    rmSync(aside, { recursive: true, force: true });
  }
  fsyncDir(dockerDir);
} finally {
  rmSync(staging, { recursive: true, force: true });
}

if (process.exitCode !== 1) {
  console.log(`Wrote generation ${generation} of the key set to ${setDir}: ${secretsFiles.length} secrets files (mode 0600) and addresses.json.`);
  console.log(JSON.stringify(addresses, null, 2));
}
