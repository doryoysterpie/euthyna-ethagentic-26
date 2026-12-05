// keys:generate: one key set, written whole into a temporary directory and renamed to docker/secrets;
// an existing docker/secrets in any form is refused. Assertions about the key files use assert.ok
// with a message naming files, so a failure prints no file content; every child's output is kept
// and the last test counts 64-hex runs in it.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const servicesDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(servicesDir, '..', '..');
const SET = ['addresses.json', 'buyer-agent.env', 'payout-keys.host.env', 'provider-alpha.env', 'provider-beta.env', 'vault-release.env'];
const ENV_FILES = SET.filter((n) => n.endsWith('.env'));
const KEY = /^0x[0-9a-f]{64}$/;
/** Any run of 64 hexadecimal digits, with or without 0x. */
const HEX64 = /[0-9a-fA-F]{64}/g;

const MESSAGES = {
  exists:
    'keys:generate refused: docker/secrets already exists. A key set is never replaced. To rotate the keys, stop the stack, remove docker/secrets and run keys:generate again.',
  lost: 'keys:generate refused: another run created docker/secrets first. This run removed its own key set.',
  shortWrite: 'keys:generate failed: a key file was not written in full. Nothing was published.',
};
const WROTE = 'keys:generate wrote docker/secrets: 5 secrets files (mode 0400) and addresses.json.';

/**
 * A directory laid out like a fresh clone: the tracked files keys:generate and its root command
 * read, copied as tracked (the link docker/addresses.json as committed), with the installed
 * dependencies linked in and no docker/secrets.
 */
function freshClone(): string {
  const root = mkdtempSync(join(tmpdir(), 'checkout-marker-'));
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'docker', 'docker-compose.yml', 'apps/services/package.json', 'apps/services/scripts/generate-keys.ts'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  for (const path of tracked) {
    const from = join(repoRoot, path);
    const to = join(root, path);
    mkdirSync(dirname(to), { recursive: true });
    if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else copyFileSync(from, to);
  }
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
  symlinkSync(join(servicesDir, 'node_modules'), join(root, 'apps', 'services', 'node_modules'));
  return root;
}

interface Run {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}
const script = (root: string) => join(root, 'apps', 'services', 'scripts', 'generate-keys.ts');
const outputs: string[] = [];
const keep = (r: Run): Run => (outputs.push(r.stdout, r.stderr), r);
const run = (root: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): Run =>
  keep(spawnSync(process.execPath, [script(root), ...args], { encoding: 'utf8', env: { ...process.env, ...env } }) as Run);
function runAsync(root: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [script(root)], { env: { ...process.env, ...env } });
  assert.ok(child.pid);
  const done = new Promise<Run>((ok) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status, signal) => ok(keep({ status, signal, stdout, stderr })));
  });
  return { pid: child.pid, done };
}

// The fixture links installed packages. It exercises pnpm without re-installing those links.
function runRoot(root: string, args: string[] = [], silent = true): Run {
  return keep(spawnSync('pnpm', [...(silent ? ['--silent'] : []), 'keys:generate', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, pnpm_config_verify_deps_before_run: 'false' },
  }) as Run);
}

const secrets = (root: string) => join(root, 'docker', 'secrets');
/** The temporary directories in docker/. */
const temps = (root: string) => readdirSync(join(root, 'docker')).filter((n) => /^\.secrets-.*\.tmp$/.test(n)).sort();

/** Every entry of the fixture: a file by its SHA-256 digest and mode, a directory by its mode, a link by its target. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const abs = join(root, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) out[rel] = `link ${readlinkSync(abs)}`;
    else if (st.isDirectory()) {
      out[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
      for (const e of readdirSync(abs)) walk(rel === '' ? e : `${rel}/${e}`);
    } else out[rel] = `${(st.mode & 0o777).toString(8)} ${createHash('sha256').update(readFileSync(abs)).digest('hex')}`;
  };
  walk('');
  return out;
}
/** The names of the entries that differ between two trees. */
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
const assertUnchanged = (before: Record<string, string>, root: string, what: string) => assert.deepEqual(changed(before, tree(root)), [], `${what} changed these entries`);

/** docker/secrets is the complete set: six files, the directory 0700, env files 0400, addresses.json 0644, and every address is its key's. Returns the addresses. */
function assertComplete(root: string, dir = secrets(root)): unknown {
  assert.ok(lstatSync(dir).isDirectory(), 'docker/secrets is not a directory');
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'docker/secrets mode');
  assert.deepEqual(readdirSync(dir).sort(), SET);
  assert.equal(statSync(join(dir, 'addresses.json')).mode & 0o777, 0o644, 'addresses.json mode');
  const keys: Record<string, string> = {};
  for (const f of ENV_FILES) {
    assert.equal(statSync(join(dir, f)).mode & 0o777, 0o400, `${f} mode`);
    for (const line of readFileSync(join(dir, f), 'utf8').trim().split('\n')) {
      const i = line.indexOf('=');
      keys[`${f}:${line.slice(0, i)}`] = line.slice(i + 1);
    }
  }
  const a = JSON.parse(readFileSync(join(dir, 'addresses.json'), 'utf8'));
  const pairs: Array<[string, string]> = [
    ['vault-release.env:BANK_AUTHORITY_PRIVATE_KEY', a.bankAuthority],
    ['vault-release.env:RELEASE_AUTHORITY_PRIVATE_KEY', a.releaseAuthority],
    ['buyer-agent.env:BUYER_AGENT_PRIVATE_KEY', a.buyerAgent],
    ['provider-alpha.env:PROVIDER_SIGNER_PRIVATE_KEY', a.providers.alpha.signer],
    ['provider-beta.env:PROVIDER_SIGNER_PRIVATE_KEY', a.providers.beta.signer],
    ['payout-keys.host.env:ALPHA_PAYOUT_PRIVATE_KEY', a.providers.alpha.payout],
    ['payout-keys.host.env:BETA_PAYOUT_PRIVATE_KEY', a.providers.beta.payout],
  ];
  assert.deepEqual(Object.keys(keys).sort(), pairs.map(([k]) => k).sort(), 'key variable names');
  for (const [k, address] of pairs) {
    const value = keys[k]!;
    assert.ok(KEY.test(value) && privateKeyToAddress(value as Hex) === address, `${k} is not a key of its listed address`);
  }
  assert.equal(new Set(pairs.map(([, address]) => address.toLowerCase())).size, 7, 'seven distinct addresses');
  return a;
}

/** The addresses a successful run printed after its fixed first line. */
function printed(stdout: string): unknown {
  const [first, ...rest] = stdout.split('\n');
  assert.equal(first, WROTE);
  return JSON.parse(rest.join('\n'));
}

/** A run that pauses at `step`, with its own pause directory, until it is released. */
interface Paused {
  readonly dir: string;
  readonly done: Promise<Run>;
  readonly pid: number;
  settled: boolean;
}
let live: Paused[] = [];
const pauseDirs: string[] = [];
function paused(root: string, step: 'checked' | 'written'): Paused {
  const dir = mkdtempSync(join(root + '-pauses', 'writer-'));
  pauseDirs.push(dir);
  const writer = runAsync(root, { KEYS_GENERATE_PAUSE_AT: step, KEYS_GENERATE_PAUSE_DIR: dir });
  const p: Paused = { dir, ...writer, settled: false };
  void p.done.then(() => (p.settled = true));
  live.push(p);
  return p;
}
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const READY_DEADLINE_MS = 15_000;
/** Waits until every run has acknowledged its pause; fails when one ends first or the deadline passes. */
async function allReady(runs: Paused[]): Promise<void> {
  const until = Date.now() + READY_DEADLINE_MS;
  for (const [i, p] of runs.entries()) {
    while (!existsSync(join(p.dir, 'ready'))) {
      assert.ok(!p.settled, `writer ${i} ended before acknowledging its pause`);
      assert.ok(Date.now() < until, `writer ${i} did not acknowledge its pause within ${READY_DEADLINE_MS} ms`);
      await sleep(20);
    }
  }
}
const release = (p: Paused) => writeFileSync(join(p.dir, 'go'), '');

const withRoot = (body: (root: string) => void | Promise<void>) => async () => {
  const root = freshClone();
  mkdirSync(root + '-pauses');
  try {
    await body(root);
  } finally {
    const left = live;
    live = [];
    left.forEach(release);
    await Promise.all(left.map((p) => p.done));
    for (const d of pauseDirs.splice(0)) rmSync(d, { recursive: true, force: true });
    try {
      assert.deepEqual(readdirSync(root + '-pauses'), [], 'pause directory teardown');
    } finally {
      rmSync(root + '-pauses', { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
};

test(
  'a fresh clone: the root command writes the complete set, read through the committed public link, and leaves no temporary directory',
  withRoot((root) => {
    assert.equal(readlinkSync(join(root, 'docker', 'addresses.json')), 'secrets/addresses.json');
    assert.equal(readlinkSync(join(root, 'docker', 'addresses.json')), readlinkSync(join(repoRoot, 'docker', 'addresses.json')));
    const r = runRoot(root);
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    const set = assertComplete(root);
    assert.deepEqual(printed(r.stdout), set, 'the printed addresses are not the written ones');
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'docker', 'addresses.json'), 'utf8')), set, 'docker/addresses.json is not the written manifest');
    assert.deepEqual(temps(root), []);
  }),
);

const PRESENT: Array<[string, (root: string) => void]> = [
  ['a complete key set', (root) => assert.equal(run(root).status, 0)],
  ['an empty directory', (root) => mkdirSync(secrets(root), { mode: 0o700 })],
  ['a regular file', (root) => writeFileSync(secrets(root), 'not a directory\n')],
  ['a link to a directory', (root) => (mkdirSync(join(root, 'elsewhere')), symlinkSync('../elsewhere', secrets(root)))],
  ['a dangling link', (root) => symlinkSync('missing', secrets(root))],
];
for (const [what, make] of PRESENT) {
  test(
    `docker/secrets present as ${what}: a run, and a run given --force, each exit 1 with the fixed refusal and change nothing anywhere in the clone`,
    withRoot((root) => {
      make(root);
      const before = tree(root);
      for (const args of [[], ['--force']]) {
        const r = run(root, args);
        assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, { status: 1, stdout: '', stderr: `${MESSAGES.exists}\n` }, args.join(' ') || 'plain');
        assertUnchanged(before, root, `the refused run (${args.join(' ') || 'plain'})`);
      }
    }),
  );
}

for (const step of ['checked', 'written'] as const) {
  for (const writers of [2, 3, 4]) {
    test(
      `${writers} runs, each acknowledged paused at ${step} before any is released: one writes the set, ${writers - 1} exit 1 with the fixed message, and no temporary directory is left`,
      withRoot(async (root) => {
        const runs = Array.from({ length: writers }, () => paused(root, step));
        await allReady(runs);
        assert.ok(!existsSync(secrets(root)), 'docker/secrets exists while every writer is paused');
        const staged = temps(root);
        assert.equal(staged.length, step === 'written' ? writers : 0, 'staged writers at barrier');
        if (step === 'written') for (const writer of runs) {
          const own = staged.find((name) => name.startsWith(`.secrets-${writer.pid}-`));
          assert.ok(own, 'writer acknowledged without its staged set');
          assertComplete(root, join(root, 'docker', own));
        }
        runs.forEach(release);
        const out = await Promise.all(runs.map((p) => p.done));
        assert.deepEqual(out.map((o) => o.status).sort(), [0, ...Array(writers - 1).fill(1)]);
        for (const o of out.filter((o) => o.status === 1)) assert.deepEqual({ stdout: o.stdout, stderr: o.stderr }, { stdout: '', stderr: `${MESSAGES.lost}\n` });
        assert.deepEqual(assertComplete(root), printed(out.find((o) => o.status === 0)!.stdout), 'the published set is not the winner\'s');
        assert.deepEqual(temps(root), [], 'a temporary directory was left');
      }),
    );
  }
}

test(
  'a run started after docker/secrets exists refuses at its start: it exits 1 with the fixed refusal and never reaches its pause',
  withRoot(async (root) => {
    assert.equal(run(root).status, 0);
    const before = tree(root);
    const late = paused(root, 'checked');
    const r = await Promise.race([late.done, sleep(READY_DEADLINE_MS).then(() => undefined)]);
    assert.ok(r !== undefined, `the run did not end within ${READY_DEADLINE_MS} ms`);
    assert.deepEqual({ status: r.status, stderr: r.stderr }, { status: 1, stderr: `${MESSAGES.exists}\n` });
    assert.equal(existsSync(join(late.dir, 'ready')), false, 'the refused run reached its pause');
    assertUnchanged(before, root, 'the refused run');
  }),
);

/** The state each stop leaves: the temporary directories and their entries, and whether docker/secrets exists. */
const AT_STOP: Record<string, { temp: string[] | undefined; secrets: boolean }> = {
  checked: { temp: undefined, secrets: false },
  'temp-made': { temp: [], secrets: false },
  'written-one': { temp: ['vault-release.env'], secrets: false },
  'written-all': { temp: SET, secrets: false },
  renamed: { temp: undefined, secrets: true },
};
for (const [step, want] of Object.entries(AT_STOP)) {
  test(
    `a run killed at ${step}: ${want.temp === undefined ? 'no temporary directory' : `a temporary directory holding ${want.temp.length} files`} and docker/secrets ${want.secrets ? 'present and complete' : 'absent'}; then ${want.secrets ? 'a run refuses and changes nothing' : 'a run writes the complete set and removes abandoned staging'}`,
    withRoot((root) => {
      const killed = run(root, [], { KEYS_GENERATE_STOP_AT: step });
      assert.equal(killed.signal, 'SIGKILL');
      const left = temps(root);
      if (want.temp === undefined) assert.deepEqual(left, [], 'temporary directories at the stop');
      else {
        assert.equal(left.length, 1, 'temporary directories at the stop');
        assert.deepEqual(readdirSync(join(root, 'docker', left[0]!)).sort(), want.temp, 'entries of the temporary directory at the stop');
      }
      assert.equal(existsSync(secrets(root)), want.secrets, 'docker/secrets at the stop');
      if (want.secrets) {
        assertComplete(root);
        const before = tree(root);
        const r = run(root);
        assert.deepEqual({ status: r.status, stderr: r.stderr }, { status: 1, stderr: `${MESSAGES.exists}\n` });
        assertUnchanged(before, root, 'the run after the stop');
      } else {
        const r = run(root);
        assert.equal(r.status, 0);
        assert.deepEqual(assertComplete(root), printed(r.stdout));
        assert.deepEqual(temps(root), [], 'abandoned staging after recovery');
      }
    }),
  );
}

test(
  'writes given one byte at a time: every file is written in full and the set is complete',
  withRoot((root) => {
    const r = run(root, [], { KEYS_GENERATE_WRITE_LIMIT: '1' });
    assert.equal(r.status, 0);
    assert.deepEqual(assertComplete(root), printed(r.stdout));
    assert.deepEqual(temps(root), []);
  }),
);

test(
  'a write that makes no progress: exit 1 with the fixed message, no docker/secrets, no temporary directory, the clone unchanged',
  withRoot((root) => {
    const before = tree(root);
    const r = run(root, [], { KEYS_GENERATE_WRITE_LIMIT: '0' });
    assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, { status: 1, stdout: '', stderr: `${MESSAGES.shortWrite}\n` });
    assertUnchanged(before, root, 'the failed run');
  }),
);

test('a killed writer is reaped while another live writer keeps its complete staging directory', withRoot(async (root) => {
  const writers = Array.from({ length: 4 }, () => paused(root, 'written'));
  await allReady(writers);
  const [killed, winner, ...remaining] = writers;
  process.kill(killed!.pid, 'SIGKILL');
  assert.equal((await killed!.done).signal, 'SIGKILL');
  release(winner!);
  assert.equal((await winner!.done).status, 0);
  assertComplete(root);
  assert.equal(temps(root).length, remaining.length, 'only live staging may remain');
  for (const writer of remaining) release(writer);
  for (const writer of remaining) assert.equal((await writer.done).status, 1);
  assert.deepEqual(temps(root), []);
}));

test('an empty destination created at the written barrier keeps its inode and mode', withRoot(async (root) => {
  const writer = paused(root, 'written');
  await allReady([writer]);
  mkdirSync(secrets(root), {mode: 0o750});
  const before = statSync(secrets(root));
  release(writer);
  const result = await writer.done;
  assert.equal(result.status, 1);
  assert.equal(result.stderr, MESSAGES.lost + '\n');
  assert.equal(statSync(secrets(root)).ino, before.ino);
  assert.equal(statSync(secrets(root)).mode, before.mode);
  assert.deepEqual(readdirSync(secrets(root)), []);
  assert.deepEqual(temps(root), []);
}));

function preload(root: string, source: string): NodeJS.ProcessEnv {
  const path = join(root, 'fault.cjs');
  writeFileSync(path, "const fs = require('node:fs');\n" + source + "\nrequire('node:module').syncBuiltinESMExports();\n");
  return { NODE_OPTIONS: '--require=' + path };
}

test('the publication helper runs in isolated mode', withRoot((root) => {
  const helper = join(root, 'docker', 'publish-keys.py');
  writeFileSync(helper, 'import sys\nassert sys.flags.isolated\n' + readFileSync(helper, 'utf8'));
  const result = run(root);
  assert.equal(result.status, 0, 'publication helper must run in isolated mode');
  assertComplete(root);
}));

for (const renamed of [false, true]) {
  test(`a helper killed ${renamed ? 'after' : 'before'} rename reports the destination state`, withRoot((root) => {
    const helper = join(root, 'docker', 'publish-keys.py');
    const hook = [
      'def interrupt():',
      '    open(__file__ + ".interrupted", "w").close()',
      '    os.kill(os.getpid(), signal.SIGKILL)',
      renamed ? 'atexit.register(interrupt)' : 'interrupt()',
    ].join('\n');
    const source = readFileSync(helper, 'utf8');
    writeFileSync(helper, `import atexit, os, signal\n${hook}\n${source}`);
    const result = run(root);
    assert.ok(existsSync(helper + '.interrupted'), 'helper must reach its interruption point');
    assert.equal(result.status, 1, 'interrupted helper must fail');
    assert.ok(result.stdout === '', 'interrupted helper must leave stdout empty');
    const expected = renamed
      ? 'keys:generate failed: docker/secrets exists after the publication helper failed.\n'
      : 'keys:generate failed: the key set could not be written. Nothing was published.\n';
    assert.ok(result.stderr === expected, 'helper failure must report the destination state in fixed text');
    assert.equal(existsSync(secrets(root)), renamed);
    if (renamed) assertComplete(root);
    assert.deepEqual(temps(root), []);
  }));
}

test('a failed destination lookup after helper failure reports unknown publication state', withRoot((root) => {
  const checkpoint = join(root, 'helper-failed');
  const lookup = join(root, 'lookup-attempted');
  writeFileSync(join(root, 'docker', 'publish-keys.py'),
    'from pathlib import Path\nPath(__file__).parents[1].joinpath("helper-failed").touch()\nraise SystemExit(7)\n');
  const env = preload(root, `
    const stat = fs.lstatSync;
    fs.lstatSync = (path, ...args) => {
      if (path === ${JSON.stringify(secrets(realpathSync(root)))} && fs.existsSync(${JSON.stringify(checkpoint)})) {
        fs.writeFileSync(${JSON.stringify(lookup)}, '');
        throw Error('private-lookup-operand');
      }
      return stat(path, ...args);
    };`);
  const result = run(root, [], env);
  assert.ok(existsSync(lookup), 'the failed helper must reach the destination lookup');
  assert.equal(result.status, 1);
  assert.ok(result.stdout === '', 'the failed lookup must leave stdout empty');
  assert.ok(result.stderr === 'keys:generate failed: the publication state could not be confirmed.\n',
    'the lookup failure must report unknown publication state in fixed text');
  assert.equal(existsSync(secrets(root)), false);
  assert.deepEqual(temps(root), []);
}));

test('a parent flush failure reports the published set and its unconfirmed durability', withRoot((root) => {
  const env = preload(root, `
    const sync = fs.fsyncSync;
    const parent = fs.statSync(${JSON.stringify(join(root, 'docker'))});
    fs.fsyncSync = fd => {
      const file = fs.fstatSync(fd);
      if (file.ino === parent.ino && file.dev === parent.dev) throw Error('injected');
      return sync(fd);
    };`);
  const result = run(root, [], env);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'keys:generate published docker/secrets, but its durability could not be confirmed.\n');
  assertComplete(root);
  assert.deepEqual(temps(root), []);
}));

test('cleanup failure prints a fixed diagnostic and the next writer recovers', withRoot((root) => {
  const result = run(root, [], { ...preload(root, "fs.rmSync = () => { throw Error('scratch-private-marker'); };"), KEYS_GENERATE_WRITE_LIMIT: '0' });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'keys:generate failed: temporary key files could not be removed.\n');
  assert.equal(run(root).status, 0);
  assertComplete(root);
  assert.deepEqual(temps(root), []);
}));

test('existing destination refusal makes no mutating filesystem calls', withRoot((root) => {
  mkdirSync(secrets(root));
  const env = preload(root, `
    const reject = () => { process.stderr.write('mutation attempted\\n'); process.exit(90); };
    for (const name of ['mkdirSync','mkdtempSync','unlinkSync','rmSync','rmdirSync','renameSync','writeSync','writeFileSync','appendFileSync','linkSync','symlinkSync','chmodSync','truncateSync','copyFileSync']) fs[name] = reject;
    const open = fs.openSync;
    fs.openSync = (path, flags, ...rest) => {
      if (typeof flags === 'number' ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC) : flags !== 'r' && flags !== 'rs') reject();
      return open(path, flags, ...rest);
    };`);
  const before = tree(root);
  const result = run(root, [], env);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, MESSAGES.exists + '\n');
  assertUnchanged(before, root, 'refusal');
}));

test('the public silent command refuses with fixed output in a marked checkout with a marked argument', withRoot((root) => {
  mkdirSync(secrets(root));
  const plain = runRoot(root, ['argument-marker'], false);
  assert.equal(plain.status, 1);
  assert.ok((plain.stdout + plain.stderr).includes(MESSAGES.exists), 'public command reports refusal');
  const result = runRoot(root, ['argument-marker']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, MESSAGES.exists + '\n');
}));

test('umask 077 preserves the documented file modes', withRoot((root) => {
  const result = run(root, [], preload(root, 'process.umask(0o077);'));
  assert.equal(result.status, 0);
  assertComplete(root);
}));

/**
 * Renders Compose in `root` with every COMPOSE_ variable cleared and EUTHYNA_DEPLOYMENT_DIR set to
 * `deployment` (cleared when undefined), and checks each service's env files.
 */
function assertKeyFiles(root: string, deployment?: string): void {
  const env: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('COMPOSE_') && k !== 'EUTHYNA_DEPLOYMENT_DIR'));
  if (deployment !== undefined) env.EUTHYNA_DEPLOYMENT_DIR = deployment;
  const r = spawnSync('docker', ['compose', 'config', '--no-env-resolution', '--format', 'json'], { cwd: root, encoding: 'utf8', env });
  assert.equal(r.status, 0);
  const services = JSON.parse(r.stdout).services;
  for (const role of ['vault-release', 'buyer-agent', 'provider-alpha', 'provider-beta']) {
    const files = services[role].env_file;
    const docker = join(realpathSync(root), 'docker');
    assert.deepEqual(files.map((file: {path: string; required?: boolean}) => [file.path, file.required ?? true]), [
      [join(docker, 'domain.env'), true], [join(deployment ?? join(docker, 'no-deployment'), 'chain.env'), false], [join(docker, 'secrets', role + '.env'), true],
    ]);
  }
}

test('rendered Compose maps each service to its distinct required key file; the only optional file is the shared chain.env, under docker/no-deployment when EUTHYNA_DEPLOYMENT_DIR is unset', withRoot((root) => {
  assertKeyFiles(root);
}));

test("rendered Compose reads the shared chain.env from EUTHYNA_DEPLOYMENT_DIR when it is set", withRoot((root) => {
  assertKeyFiles(root, join(root, '.deployments', '31337-0xdeployment'));
}));

test('the rendered Compose check ignores a COMPOSE_FILE in the environment that adds an env file', withRoot((root) => {
  writeFileSync(join(root, 'compose-extra.yml'), 'services:\n  vault-release:\n    env_file:\n      - path: docker/extra.env\n        required: false\n');
  const saved = process.env.COMPOSE_FILE;
  process.env.COMPOSE_FILE = 'docker-compose.yml:compose-extra.yml';
  try {
    assertKeyFiles(root);
  } finally {
    if (saved === undefined) delete process.env.COMPOSE_FILE;
    else process.env.COMPOSE_FILE = saved;
  }
}));

for (const [what, value] of [['unset', undefined], ['naming a directory with no chain.env', 'empty-deployment']] as const) {
  test(`EUTHYNA_DEPLOYMENT_DIR ${what} prevents the launcher invoking Docker`, withRoot((root) => {
    mkdirSync(secrets(root));
    mkdirSync(join(root, 'empty-deployment'));
    const invoked = join(root, 'invoked');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\ntouch "$INVOKED"\n', {mode: 0o755});
    const env: Record<string, string | undefined> = { ...process.env, PATH: bin + ':' + process.env.PATH, INVOKED: invoked };
    delete env.EUTHYNA_DEPLOYMENT_DIR;
    if (value !== undefined) env.EUTHYNA_DEPLOYMENT_DIR = join(root, value);
    const result = keep(spawnSync('sh', [join(root, 'docker', 'up.sh')], { encoding: 'utf8', env }) as Run);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'stack:up refused: EUTHYNA_DEPLOYMENT_DIR does not name a deployment directory holding chain.env. Set it to the directory deploy-local printed.\n');
    assert.equal(existsSync(invoked), false);
  }));
}

test('a deployment directory holding chain.env lets the launcher invoke Docker', withRoot((root) => {
  mkdirSync(secrets(root));
  mkdirSync(join(root, 'deployment'));
  writeFileSync(join(root, 'deployment', 'chain.env'), 'RECORD_CHAIN_ID=31337\n');
  const invoked = join(root, 'invoked');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\ntouch "$INVOKED"\n', {mode: 0o755});
  const result = keep(spawnSync('sh', [join(root, 'docker', 'up.sh')], {
    encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, INVOKED: invoked, EUTHYNA_DEPLOYMENT_DIR: join(root, 'deployment') },
  }) as Run);
  assert.equal(result.status, 0);
  assert.equal(existsSync(invoked), true);
}));

test('a linked secrets directory prevents the launcher invoking Docker', withRoot((root) => {
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync('../elsewhere', secrets(root));
  const invoked = join(root, 'invoked');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\ntouch "$INVOKED"\n', {mode: 0o755});
  const result = keep(spawnSync('sh', [join(root, 'docker', 'up.sh')], {
    encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, INVOKED: invoked },
  }) as Run);
  assert.equal(result.status, 1);
  assert.equal(existsSync(invoked), false);
}));

test('no output of any run in this file holds a run of 64 hexadecimal digits, with or without 0x', () => {
  assert.ok(outputs.length > 0);
  const count = outputs.reduce((n, o) => n + (o.match(HEX64)?.length ?? 0), 0);
  assert.ok(count === 0, `${count} runs of 64 hexadecimal digits in the output of ${outputs.length / 2} runs`);
});
