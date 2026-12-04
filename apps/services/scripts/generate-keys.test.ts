// keys:generate: one key set, written whole into a temporary directory and renamed to docker/secrets;
// an existing docker/secrets in any form is refused. Assertions about the key files use assert.ok
// with a message naming files, so a failure prints no file content; every child's output is kept
// and the last test counts 64-hex runs in it.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const root = mkdtempSync(join(tmpdir(), 'keys-'));
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'package.json', 'pnpm-workspace.yaml', 'docker', 'apps/services/package.json', 'apps/services/scripts/generate-keys.ts'], {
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
const runAsync = (root: string, env: NodeJS.ProcessEnv) =>
  new Promise<Run>((ok) => {
    const child = spawn(process.execPath, [script(root)], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status, signal) => ok(keep({ status, signal, stdout, stderr })));
  });

/**
 * The root command, followed through the copied package files: the root keys:generate filters to
 * the services package, whose keys:generate is run in its own directory. pnpm itself is not run
 * here, because an install inside the fixture would follow the linked dependencies.
 */
function runRoot(root: string): Run {
  const rootScript = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['keys:generate'];
  assert.equal(rootScript, 'pnpm --filter @euthyna/services keys:generate');
  const services = JSON.parse(readFileSync(join(root, 'apps', 'services', 'package.json'), 'utf8'));
  assert.equal(services.name, '@euthyna/services');
  const [command, ...rest] = (services.scripts['keys:generate'] as string).split(' ');
  assert.equal(command, 'node');
  return keep(spawnSync(process.execPath, rest, { cwd: join(root, 'apps', 'services'), encoding: 'utf8' }) as Run);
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
function assertComplete(root: string): unknown {
  const dir = secrets(root);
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
  settled: boolean;
}
let live: Paused[] = [];
const pauseDirs: string[] = [];
function paused(root: string, step: 'checked' | 'written'): Paused {
  const dir = mkdtempSync(join(tmpdir(), 'keys-pause-'));
  pauseDirs.push(dir);
  const p: Paused = { dir, done: runAsync(root, { KEYS_GENERATE_PAUSE_AT: step, KEYS_GENERATE_PAUSE_DIR: dir }), settled: false };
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
  try {
    await body(root);
  } finally {
    const left = live;
    live = [];
    left.forEach(release);
    await Promise.all(left.map((p) => p.done));
    for (const d of pauseDirs.splice(0)) rmSync(d, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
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
    `a run killed at ${step}: ${want.temp === undefined ? 'no temporary directory' : `a temporary directory holding ${want.temp.length} files`} and docker/secrets ${want.secrets ? 'present and complete' : 'absent'}; then ${want.secrets ? 'a run refuses and changes nothing' : 'a run writes the complete set beside the killed run\'s directory'}`,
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
        assert.deepEqual(temps(root), left, 'the run after the stop left or removed a temporary directory');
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

test('no output of any run in this file holds a run of 64 hexadecimal digits, with or without 0x', () => {
  assert.ok(outputs.length > 0);
  const count = outputs.reduce((n, o) => n + (o.match(HEX64)?.length ?? 0), 0);
  assert.ok(count === 0, `${count} runs of 64 hexadecimal digits in the output of ${outputs.length / 2} runs`);
});
