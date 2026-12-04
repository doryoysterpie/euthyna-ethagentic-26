// Generates the five role keys and the two payout addresses for local runs.
//
// Layout, all under docker/secrets/ (never committed, never copied into an image):
//   state.sqlite              the writer lock and the generation record
//   generations/<n>-<tag>/    one directory per generation, written whole and never changed after:
//                             one secrets file per service holding only its own keys, a host-only
//                             payout file that no container mounts, addresses.json with the public
//                             addresses, and a file named generation
//   current                   a symbolic link to generations/<n>-<tag>: the published generation
// docker/addresses.json is a committed link to secrets/current/addresses.json.
// Private keys are never printed.
//
// A run reads the published generation when it starts. Without --force it refuses when a
// generation, or a key set from before generations, exists. It then takes the writer lock: a
// BEGIN IMMEDIATE transaction on state.sqlite. SQLite holds it with a file lock that the operating
// system releases when the process ends, however it ends. Holding the lock, the run reads the
// generation again and refuses if it is not the one it read at its start. It writes the new
// generation into a new directory, records it, makes a new link and renames it over current, and
// commits. Nothing is moved aside or deleted. current always names a complete generation.
//
// The record is one row: generation, an integer from 1 to 2^53 - 2 (CHECK constraint), and the
// directory name. A record that is not one such row, a current that does not name a complete
// generation, or a current that names neither the recorded generation nor the next one (a run
// stopped after renaming its link and before committing) is refused before anything is written.
//
// Test hooks: KEYS_GENERATE_PAUSE_AT=<step> with KEYS_GENERATE_PAUSE_DIR=<dir> makes the run create
// <dir>/ready at that step (before-lock or locked) and wait until <dir>/go exists;
// KEYS_GENERATE_STOP_AT=<step> stops the process with SIGKILL at that step (locked, written-one,
// written-all, linked, swapped).

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readlinkSync, renameSync, symlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const secretsDir = join(repoRoot, 'docker', 'secrets');
const generationsDir = join(secretsDir, 'generations');
const currentLink = join(secretsDir, 'current');
const statePath = join(secretsDir, 'state.sqlite');
const force = process.argv.includes('--force');

/** The largest generation a record may hold, so that the next one is still a safe integer. */
const MAX_GENERATION = Number.MAX_SAFE_INTEGER - 1;
const SECRETS_FILES = ['vault-release.env', 'buyer-agent.env', 'provider-alpha.env', 'provider-beta.env', 'payout-keys.host.env'];
const SET_FILES = [...SECRETS_FILES, 'addresses.json', 'generation'];
const DIR_NAME = /^([1-9][0-9]{0,15})-([0-9a-f]{16})$/;

class Refusal extends Error {}
function refuse(reason: string): never {
  throw new Refusal(reason);
}
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function stopAt(step: string): void {
  if (process.env.KEYS_GENERATE_STOP_AT === step) process.kill(process.pid, 'SIGKILL');
}
function pauseAt(step: string): void {
  const dir = process.env.KEYS_GENERATE_PAUSE_DIR;
  if (process.env.KEYS_GENERATE_PAUSE_AT !== step || dir === undefined) return;
  closeSync(openSync(join(dir, 'ready'), 'w'));
  while (!existsSync(join(dir, 'go'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

/** The generation number a directory name carries. */
function generationOfName(name: string, what: string): number {
  const m = DIR_NAME.exec(name);
  const n = m === null ? NaN : Number(m[1]);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_GENERATION) refuse(`${what} ${JSON.stringify(name)}, which is not a generation directory`);
  return n;
}

interface Generation {
  readonly generation: number;
  readonly dir: string;
}

/** The generation current names, checked complete; undefined when there is no current. */
function readCurrent(): Generation | undefined {
  let target: string;
  try {
    target = readlinkSync(currentLink);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'EINVAL') refuse('docker/secrets/current is not a symbolic link');
    throw err;
  }
  if (!target.startsWith('generations/')) refuse(`docker/secrets/current points to ${JSON.stringify(target)}, outside generations/`);
  const dir = target.slice('generations/'.length);
  const generation = generationOfName(dir, 'docker/secrets/current points to');
  for (const f of SET_FILES) if (!existsSync(join(generationsDir, dir, f))) refuse(`generation ${generation} in ${dir} has no ${f}`);
  return { generation, dir };
}

/** The committed record, checked; undefined when no generation has been recorded. */
function readRecord(db: DatabaseSync): Generation | undefined {
  let rows: Array<Record<string, unknown>>;
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'state'").get() === undefined) return undefined;
    const select = db.prepare('SELECT typeof(generation) AS type, generation, dir FROM state');
    select.setReadBigInts(true);
    rows = select.all() as Array<Record<string, unknown>>;
  } catch (err) {
    refuse(`docker/secrets/state.sqlite cannot be read: ${messageOf(err)}`);
  }
  if (rows.length === 0) return undefined;
  if (rows.length > 1) refuse(`docker/secrets/state.sqlite holds ${rows.length} generation records, not one`);
  const row = rows[0]!;
  if (row.type !== 'integer') refuse(`the generation record is of type ${String(row.type)}, not an integer`);
  const g = row.generation as bigint;
  if (g < 1n || g > BigInt(MAX_GENERATION)) refuse(`the generation record ${g} is outside 1..${MAX_GENERATION}`);
  if (typeof row.dir !== 'string' || generationOfName(row.dir, 'the generation record names') !== Number(g)) {
    refuse(`the generation record ${g} does not name a directory of generation ${g}`);
  }
  return { generation: Number(g), dir: row.dir };
}

/** The published generation: the record, or the next one when a run stopped between its rename and its commit. */
function published(db: DatabaseSync): number | undefined {
  const record = readRecord(db);
  const current = readCurrent();
  if (record === undefined && current === undefined) return undefined;
  if (current === undefined) refuse(`the record names generation ${record!.generation} but docker/secrets/current does not exist`);
  const recorded = record?.generation ?? 0;
  if (current.dir === record?.dir || current.generation === recorded + 1) return current.generation;
  refuse(`docker/secrets/current names generation ${current.generation}, which is neither the recorded generation ${recorded} nor the next`);
}

const legacy = () => SET_FILES.some((f) => existsSync(join(secretsDir, f)));
const describe = (g: number | undefined) => (g === undefined ? 'no generation' : `generation ${g}`);

interface Key {
  readonly variable: string;
  readonly privateKey: Hex;
  readonly address: Hex;
}
function newKey(variable: string): Key {
  const privateKey = generatePrivateKey();
  return { variable, privateKey, address: privateKeyToAddress(privateKey) };
}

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

mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
let db: DatabaseSync;
try {
  db = new DatabaseSync(statePath);
  db.exec('PRAGMA busy_timeout = 120000');
} catch (err) {
  console.error(`Refusing to publish a key set in ${secretsDir}: docker/secrets/state.sqlite cannot be opened: ${messageOf(err)}.`);
  process.exit(1);
}

try {
  // Read before any key is generated: the one generation this run may replace.
  const observed = published(db);
  if (!force && observed !== undefined) refuse(`${describe(observed)} exists; pass --force to replace it`);
  if (!force && legacy()) refuse('a key set from before generations exists in docker/secrets; pass --force to publish generation 1 beside it');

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

  pauseAt('before-lock');
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    refuse(`the writer lock on docker/secrets/state.sqlite was not granted: ${messageOf(err)}`);
  }
  try {
    stopAt('locked');
    pauseAt('locked');
    const now = published(db);
    if (now !== observed) refuse(`another run published ${describe(now)} after this run started at ${describe(observed)}`);
    const generation = (now ?? 0) + 1;
    if (generation > MAX_GENERATION) refuse(`generation ${generation} would exceed ${MAX_GENERATION}`);
    db.exec(
      `CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), ` +
        `generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation >= 1 AND generation <= ${MAX_GENERATION}), ` +
        `dir TEXT NOT NULL)`,
    );

    // The whole generation, in a directory of its own.
    const name = `${generation}-${randomBytes(8).toString('hex')}`;
    const dir = join(generationsDir, name);
    mkdirSync(generationsDir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    for (const { name: file, keys } of secretsFiles) {
      writeNew(join(dir, file), keys.map((k) => `${k.variable}=${k.privateKey}\n`).join(''), 0o600);
      stopAt('written-one');
    }
    writeNew(join(dir, 'addresses.json'), `${JSON.stringify(addresses, null, 2)}\n`, 0o644);
    writeNew(join(dir, 'generation'), `${generation}\n`, 0o644);
    fsyncDir(dir);
    fsyncDir(generationsDir);
    stopAt('written-all');

    // Record it, then publish it with one rename of a new link over current, then commit.
    db.prepare(
      'INSERT INTO state (id, generation, dir) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, dir = excluded.dir',
    ).run(BigInt(generation), name);
    const link = join(secretsDir, `.current-${name}`);
    symlinkSync(`generations/${name}`, link);
    stopAt('linked');
    renameSync(link, currentLink);
    fsyncDir(secretsDir);
    stopAt('swapped');
    db.exec('COMMIT');

    console.log(`Wrote generation ${generation} of the key set to ${dir} and pointed ${currentLink} at it: ${secretsFiles.length} secrets files (mode 0600) and addresses.json.`);
    console.log(JSON.stringify(addresses, null, 2));
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
} catch (err) {
  if (!(err instanceof Refusal)) throw err;
  console.error(`Refusing to publish a key set in ${secretsDir}: ${err.message}.`);
  process.exitCode = 1;
} finally {
  db.close();
}
