// Generates the five role keys and the two payout addresses for local runs, into docker/secrets/
// (never committed, never copied into an image):
//   vault-release.env, buyer-agent.env, provider-alpha.env, provider-beta.env
//                         one file per service holding only its own keys, mode 0400
//   payout-keys.host.env  the two payout keys, mode 0400; no container mounts it
//   addresses.json        the public addresses, mode 0644
// The directory is mode 0700. docker/addresses.json is a committed link to secrets/addresses.json.
// Private keys are never printed.
//
// A writer refuses an existing destination before staging. Publication uses the host's exclusive
// directory rename. A writer can reclaim a dead process's staging directory before publication.
// Test hooks:
//   KEYS_GENERATE_PAUSE_AT=<step> with KEYS_GENERATE_PAUSE_DIR=<dir>: at that step (checked or written)
//     the run creates <dir>/ready and waits until <dir>/go exists.
//   KEYS_GENERATE_STOP_AT=<step>: the process stops itself with SIGKILL at that step (checked,
//     temp-made, written-one, written-all, renamed).
//   KEYS_GENERATE_WRITE_LIMIT=<n>: each write call is given at most n bytes.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const dockerDir = resolve(import.meta.dirname, '..', '..', '..', 'docker');
const secretsDir = join(dockerDir, 'secrets');

const MESSAGES = {
  exists:
    'keys:generate refused: docker/secrets already exists. A key set is never replaced. To rotate the keys, stop the stack, remove docker/secrets and run keys:generate again.',
  unreadable: 'keys:generate failed: docker/secrets could not be examined. Nothing was written.',
  lost: 'keys:generate refused: another run created docker/secrets first. This run removed its own key set.',
  shortWrite: 'keys:generate failed: a key file was not written in full. Nothing was published.',
  cleanup: 'keys:generate failed: temporary key files could not be removed.',
  durability: 'keys:generate published docker/secrets, but its durability could not be confirmed.',
  destinationPresent: 'keys:generate failed: docker/secrets exists after the publication helper failed.',
  destinationUnknown: 'keys:generate failed: the publication state could not be confirmed.',
  failed: 'keys:generate failed: the key set could not be written. Nothing was published.',
} as const;
class Stop extends Error {
  readonly kind: keyof typeof MESSAGES;
  constructor(kind: keyof typeof MESSAGES) {
    super(kind);
    this.kind = kind;
  }
}

function stopAt(step: string): void {
  if (process.env.KEYS_GENERATE_STOP_AT === step) process.kill(process.pid, 'SIGKILL');
}
function pauseAt(step: string): void {
  const dir = process.env.KEYS_GENERATE_PAUSE_DIR;
  if (process.env.KEYS_GENERATE_PAUSE_AT !== step || dir === undefined) return;
  closeSync(openSync(join(dir, 'ready'), 'w'));
  while (!existsSync(join(dir, 'go'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

const limit = process.env.KEYS_GENERATE_WRITE_LIMIT === undefined ? Infinity : Number(process.env.KEYS_GENERATE_WRITE_LIMIT);

/** Creates the file exclusively, writes every byte and flushes it; a write that makes no progress fails. */
function writeNew(path: string, text: string, mode: number): void {
  const bytes = Buffer.from(text, 'utf8');
  const fd = openSync(path, 'wx', mode);
  try {
    let done = 0;
    while (done < bytes.length) {
      const n = writeSync(fd, bytes, done, Math.min(bytes.length - done, limit));
      if (!(n > 0)) throw new Stop('shortWrite');
      done += n;
    }
    fchmodSync(fd, mode);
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

interface Key {
  readonly variable: string;
  readonly privateKey: Hex;
  readonly address: Hex;
}
function newKey(variable: string): Key {
  const privateKey = generatePrivateKey();
  return { variable, privateKey, address: privateKeyToAddress(privateKey) };
}

/** Refuses when docker/secrets exists in any form: a directory, a file, a link or a dangling link. */
function refuseIfPresent(): void {
  let present: boolean;
  try {
    present = lstatSync(secretsDir, { throwIfNoEntry: false }) !== undefined;
  } catch {
    throw new Stop('unreadable');
  }
  if (present) throw new Stop('exists');
}

function removeAbandoned(): void {
  for (const entry of readdirSync(dockerDir, { withFileTypes: true })) {
    const match = /^\.secrets-([1-9][0-9]*)-[0-9a-f]{16}\.tmp$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) continue;
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        try {
          rmSync(join(dockerDir, entry.name), { recursive: true, force: true });
        } catch {
          throw new Stop('cleanup');
        }
      }
    }
  }
}

let temp: string | undefined;
try {
  refuseIfPresent();
  stopAt('checked');
  pauseAt('checked');

  removeAbandoned();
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

  const dir = join(dockerDir, `.secrets-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  mkdirSync(dir, { mode: 0o700 });
  temp = dir;
  stopAt('temp-made');
  for (const { name, keys } of secretsFiles) {
    writeNew(join(dir, name), keys.map((k) => `${k.variable}=${k.privateKey}\n`).join(''), 0o400);
    stopAt('written-one');
  }
  writeNew(join(dir, 'addresses.json'), `${JSON.stringify(addresses, null, 2)}\n`, 0o644);
  fsyncDir(dir);
  stopAt('written-all');
  pauseAt('written');

  removeAbandoned();
  const publication = spawnSync('python3', ['-I', join(dockerDir, 'publish-keys.py'), dir, secretsDir], { stdio: 'ignore' });
  if (publication.status === constants.errno.EEXIST) throw new Stop('lost');
  if (publication.status !== 0) {
    let destination;
    try {
      destination = lstatSync(secretsDir, { throwIfNoEntry: false });
    } catch {
      throw new Stop('destinationUnknown');
    }
    throw new Stop(destination ? 'destinationPresent' : 'failed');
  }
  temp = undefined;
  try {
    fsyncDir(dockerDir);
  } catch {
    throw new Stop('durability');
  }
  stopAt('renamed');

  console.log(`keys:generate wrote docker/secrets: ${secretsFiles.length} secrets files (mode 0400) and addresses.json.`);
  console.log(JSON.stringify(addresses, null, 2));
} catch (err) {
  let message = MESSAGES[err instanceof Stop ? err.kind : 'failed'];
  if (temp !== undefined) {
    try {
      rmSync(temp, { recursive: true, force: true });
    } catch {
      message = MESSAGES.cleanup;
    }
  }
  console.error(message);
  process.exitCode = 1;
}
