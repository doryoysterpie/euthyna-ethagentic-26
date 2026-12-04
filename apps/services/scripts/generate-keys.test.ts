// keys:generate: the writer lock, the generation record and the current link.
// Every comparison of the key set is by SHA-256 digest, and a failure names files, never contents:
// no output of these tests contains a private key.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';

const servicesDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(servicesDir, '..', '..');
const SET = ['addresses.json', 'buyer-agent.env', 'generation', 'payout-keys.host.env', 'provider-alpha.env', 'provider-beta.env', 'vault-release.env'];
const KEY = /0x[0-9a-fA-F]{64}/;

/**
 * A directory laid out like a fresh clone: the tracked files keys:generate and its root command
 * read, copied from the repository as tracked (the link docker/addresses.json as committed), with
 * the installed dependencies linked in and no docker/secrets/.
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
const runAsync = (root: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
  new Promise<Run>((ok) => {
    const child = spawn(process.execPath, [script(root), ...args], { env: { ...process.env, ...env } });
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
function runRoot(root: string, args: string[] = []): Run {
  const rootScript = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['keys:generate'];
  assert.equal(rootScript, 'pnpm --filter @euthyna/services keys:generate');
  const services = JSON.parse(readFileSync(join(root, 'apps', 'services', 'package.json'), 'utf8'));
  assert.equal(services.name, '@euthyna/services');
  const [command, ...rest] = (services.scripts['keys:generate'] as string).split(' ');
  assert.equal(command, 'node');
  return keep(spawnSync(process.execPath, [...rest, ...args], { cwd: join(root, 'apps', 'services'), encoding: 'utf8' }) as Run);
}

const secrets = (root: string) => join(root, 'docker', 'secrets');

/** A run started to pause at `step` (before-lock or locked) until it is released. */
interface Paused {
  readonly dir: string;
  readonly done: Promise<Run>;
  settled: boolean;
}
/** Every paused run of the current test; each is released when the test ends, passed or failed. */
const live: Paused[] = [];
function paused(root: string, args: string[], step: 'before-lock' | 'locked'): Paused {
  const dir = mkdtempSync(join(tmpdir(), 'pause-'));
  const p: Paused = { dir, done: runAsync(root, args, { KEYS_GENERATE_PAUSE_AT: step, KEYS_GENERATE_PAUSE_DIR: dir }), settled: false };
  void p.done.then(() => (p.settled = true));
  live.push(p);
  return p;
}
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** Resolves once the run has reached its pause point, or has ended without reaching it. */
async function reached(p: Paused): Promise<void> {
  while (!existsSync(join(p.dir, 'ready')) && !p.settled) await sleep(20);
}
const release = (p: Paused) => writeFileSync(join(p.dir, 'go'), '');

/** Every entry under docker/secrets: a file by its SHA-256 digest, a link by its target. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const abs = join(secrets(root), rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) out[rel] = `link ${readlinkSync(abs)}`;
    else if (st.isDirectory()) {
      out[rel] = 'dir';
      for (const e of readdirSync(abs)) walk(rel === '' ? e : `${rel}/${e}`);
    } else out[rel] = createHash('sha256').update(readFileSync(abs)).digest('hex');
  };
  if (existsSync(secrets(root))) walk('');
  return out;
}
/** The names of the entries that differ between two trees. */
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
const assertUnchanged = (before: Record<string, string>, root: string, what: string) => assert.deepEqual(changed(before, tree(root)), [], `${what} changed these entries`);

/** The generation current names, or undefined; the link is read once. */
function current(root: string): { generation: number; dir: string } | undefined {
  let target: string;
  try {
    target = readlinkSync(join(secrets(root), 'current'));
  } catch {
    return undefined;
  }
  const m = /^generations\/(([1-9][0-9]*)-[0-9a-f]{16})$/.exec(target);
  assert.ok(m, `current points to ${target}`);
  return { generation: Number(m[2]), dir: join(secrets(root), 'generations', m[1]!) };
}

/** The published generation is complete: seven files, secrets at mode 0600, and every address is its key's address. Returns its addresses. */
function assertComplete(root: string): { generation: number; addresses: unknown } {
  const c = current(root);
  assert.ok(c, 'no current generation');
  assert.deepEqual(readdirSync(c.dir).sort(), SET);
  assert.equal(readFileSync(join(c.dir, 'generation'), 'utf8'), `${c.generation}\n`);
  const keys: Record<string, Hex> = {};
  for (const f of SET.filter((n) => n.endsWith('.env'))) {
    assert.equal(statSync(join(c.dir, f)).mode & 0o777, 0o600, `${f} mode`);
    for (const line of readFileSync(join(c.dir, f), 'utf8').trim().split('\n')) {
      const [variable, value] = line.split('=') as [string, Hex];
      keys[`${f}:${variable}`] = value;
    }
  }
  const a = JSON.parse(readFileSync(join(c.dir, 'addresses.json'), 'utf8'));
  const pairs: Array<[string, string]> = [
    ['vault-release.env:BANK_AUTHORITY_PRIVATE_KEY', a.bankAuthority],
    ['vault-release.env:RELEASE_AUTHORITY_PRIVATE_KEY', a.releaseAuthority],
    ['buyer-agent.env:BUYER_AGENT_PRIVATE_KEY', a.buyerAgent],
    ['provider-alpha.env:PROVIDER_SIGNER_PRIVATE_KEY', a.providers.alpha.signer],
    ['provider-beta.env:PROVIDER_SIGNER_PRIVATE_KEY', a.providers.beta.signer],
    ['payout-keys.host.env:ALPHA_PAYOUT_PRIVATE_KEY', a.providers.alpha.payout],
    ['payout-keys.host.env:BETA_PAYOUT_PRIVATE_KEY', a.providers.beta.payout],
  ];
  assert.deepEqual(Object.keys(keys).sort(), pairs.map(([k]) => k).sort(), 'key lines');
  for (const [k, address] of pairs) assert.ok(KEY.test(keys[k] ?? '') && privateKeyToAddress(keys[k]!) === address, `${k} does not belong to its listed address`);
  return { generation: c.generation, addresses: a };
}

/** The generation and addresses a successful run printed. */
const printed = (stdout: string) => ({ generation: Number(/Wrote generation (\d+) /.exec(stdout)?.[1]), addresses: JSON.parse(stdout.slice(stdout.indexOf('{'))) });

const withRoot = (body: (root: string) => void | Promise<void>) => async () => {
  const root = freshClone();
  try {
    await body(root);
  } finally {
    const left = live.splice(0);
    left.forEach(release);
    await Promise.all(left.map((p) => p.done));
    rmSync(root, { recursive: true, force: true });
  }
};

test(
  'a fresh clone: the root command publishes generation 1, read through the committed public link; a second run refuses and changes nothing',
  withRoot((root) => {
    assert.equal(readlinkSync(join(root, 'docker', 'addresses.json')), readlinkSync(join(repoRoot, 'docker', 'addresses.json')));
    const first = runRoot(root);
    assert.equal(first.status, 0, first.stderr);
    const set = assertComplete(root);
    assert.equal(set.generation, 1);
    const pub = JSON.parse(readFileSync(join(root, 'docker', 'addresses.json'), 'utf8'));
    assert.deepEqual(pub, set.addresses, 'docker/addresses.json is not the published manifest');
    assert.deepEqual(pub, printed(first.stdout).addresses, 'docker/addresses.json is not the printed manifest');
    const before = tree(root);
    const second = runRoot(root);
    assert.notEqual(second.status, 0, 'a second run without --force must refuse');
    assert.match(second.stderr, /generation 1 exists; pass --force/);
    assertUnchanged(before, root, 'a refused run');
  }),
);

test(
  'a key set from before generations: a plain run refuses and changes nothing; --force publishes generation 1 beside it and leaves it as it was',
  withRoot((root) => {
    mkdirSync(secrets(root), { mode: 0o700 });
    for (const f of SET) writeFileSync(join(secrets(root), f), `legacy ${f}\n`, { mode: 0o600 });
    const before = tree(root);
    const plain = run(root);
    assert.equal(plain.status, 1);
    assert.match(plain.stderr, /a key set from before generations exists/);
    assertUnchanged({ ...before, 'state.sqlite': tree(root)['state.sqlite']! }, root, 'a refused run');
    const forced = run(root, ['--force']);
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(assertComplete(root).generation, 1);
    for (const f of SET) assert.equal(readFileSync(join(secrets(root), f), 'utf8'), `legacy ${f}\n`, `${f} changed`);
  }),
);

for (const writers of [3, 4]) {
  test(
    `${writers} overlapping --force runs over generation 1, all past their start before any takes the lock: one success, ${writers - 1} refusals, the winner's printed set published as generation 2`,
    withRoot(async (root) => {
      assert.equal(run(root).status, 0);
      const runs = Array.from({ length: writers }, () => paused(root, ['--force'], 'before-lock'));
      for (const p of runs) await reached(p);
      runs.forEach(release);
      const out = await Promise.all(runs.map((p) => p.done));
      const report = out.map((o) => `${o.status} ${o.stderr}`).join('\n');
      assert.deepEqual(out.map((o) => o.status).sort(), [0, ...Array(writers - 1).fill(1)], report);
      for (const o of out.filter((o) => o.status === 1)) assert.match(o.stderr, /another run published generation 2 after this run started at generation 1/);
      const won = printed(out.find((o) => o.status === 0)!.stdout);
      const set = assertComplete(root);
      assert.deepEqual(set, won);
      assert.equal(set.generation, 2);
      assert.equal(readdirSync(join(secrets(root), 'generations')).length, 2, 'a refused run wrote a generation');
    }),
  );
}

for (const existing of [false, true]) {
  test(
    `a --force run and a plain run overlapping ${existing ? 'over generation 1' : 'on a fresh clone'}: one success, one refusal, the printed set published`,
    withRoot(async (root) => {
      if (existing) assert.equal(run(root).status, 0);
      const runs = [paused(root, ['--force'], 'before-lock'), paused(root, [], 'before-lock')];
      for (const p of runs) await reached(p);
      runs.forEach(release);
      const out = await Promise.all(runs.map((p) => p.done));
      assert.deepEqual(out.map((o) => o.status).sort(), [0, 1], out.map((o) => o.stderr).join('\n'));
      if (existing) assert.equal(out[0]!.status, 0, 'the --force run should win over generation 1');
      assert.deepEqual(assertComplete(root), printed(out.find((o) => o.status === 0)!.stdout));
    }),
  );
}

test(
  'a --force run that starts while another holds the writer lock waits for it, then refuses; the holder\'s set is published',
  withRoot(async (root) => {
    assert.equal(run(root).status, 0);
    const holder = paused(root, ['--force'], 'locked');
    await reached(holder);
    const late = paused(root, ['--force'], 'before-lock');
    await reached(late);
    release(late);
    // The late run now asks for the lock the holder has; it may not finish while the holder holds it.
    await Promise.race([late.done, sleep(1000)]);
    assert.equal(late.settled, false, 'the late run finished while another run held the writer lock');
    release(holder);
    const [h, l] = await Promise.all([holder.done, late.done]);
    assert.equal(h.status, 0, h.stderr);
    assert.equal(l.status, 1, l.stderr);
    assert.match(l.stderr, /another run published generation 2 after this run started at generation 1/);
    assert.deepEqual(assertComplete(root), printed(h.stdout));
  }),
);

test(
  'consecutive --force runs: each succeeds one generation after the one it read, and the last is published',
  withRoot((root) => {
    assert.equal(run(root).status, 0);
    const generations = [2, 3, 4].map((g) => {
      const r = run(root, ['--force']);
      assert.equal(r.status, 0, r.stderr);
      const p = printed(r.stdout);
      assert.equal(p.generation, g);
      return p;
    });
    assert.deepEqual(assertComplete(root), generations.at(-1));
  }),
);

const STEPS = ['locked', 'written-one', 'written-all', 'linked', 'swapped'];
for (const step of STEPS) {
  test(
    `a --force run killed at ${step} over generation 1: generation ${step === 'swapped' ? 2 : 1} is current and complete; a plain run refuses; the next --force run publishes the next generation`,
    withRoot((root) => {
      assert.equal(run(root).status, 0);
      const first = assertComplete(root);
      const firstDir = current(root)!.dir;
      const firstFiles = tree(root);
      const killed = run(root, ['--force'], { KEYS_GENERATE_STOP_AT: step });
      assert.equal(killed.signal, 'SIGKILL');
      const now = assertComplete(root);
      if (step === 'swapped') assert.equal(now.generation, 2);
      else {
        assert.deepEqual(now, first);
        assert.equal(current(root)!.dir, firstDir);
      }
      const rel = (p: string) => p.slice(secrets(root).length + 1);
      for (const [k, v] of Object.entries(firstFiles)) if (k.startsWith(`${rel(firstDir)}/`)) assert.equal(tree(root)[k], v, `${k} changed`);
      const before = tree(root);
      const plain = run(root);
      assert.equal(plain.status, 1);
      assert.match(plain.stderr, new RegExp(`generation ${now.generation} exists`));
      assertUnchanged(before, root, 'a refused run');
      const next = run(root, ['--force']);
      assert.equal(next.status, 0, next.stderr);
      assert.deepEqual(assertComplete(root), printed(next.stdout));
      assert.equal(printed(next.stdout).generation, now.generation + 1);
    }),
  );
  test(
    `a run killed at ${step} on a fresh clone: ${step === 'swapped' ? 'generation 1 is current and complete and a plain run refuses' : 'no generation is current and the next plain run publishes generation 1'}`,
    withRoot((root) => {
      const killed = run(root, [], { KEYS_GENERATE_STOP_AT: step });
      assert.equal(killed.signal, 'SIGKILL');
      const next = run(root);
      if (step === 'swapped') {
        assert.equal(assertComplete(root).generation, 1);
        assert.equal(next.status, 1);
        assert.match(next.stderr, /generation 1 exists/);
      } else {
        assert.equal(next.status, 0, next.stderr);
        assert.equal(assertComplete(root).generation, 1);
      }
    }),
  );
}

const CORRUPT: Array<[string, (root: string) => void, RegExp]> = [
  ['state.sqlite is not a database', (root) => writeFileSync(join(secrets(root), 'state.sqlite'), 'not a database, sixteen bytes and more'), /cannot be (read|opened)/],
  ...(
    [
      ['-1', /the generation record -1 is outside 1\.\.9007199254740990/],
      ['0', /the generation record 0 is outside 1\.\.9007199254740990/],
      ['9007199254740991', /the generation record 9007199254740991 is outside 1\.\.9007199254740990/],
      ['9223372036854775807', /the generation record 9223372036854775807 is outside 1\.\.9007199254740990/],
      ["'2'", /the generation record is of type text, not an integer/],
      ['1.5', /the generation record is of type real, not an integer/],
    ] as const
  ).map(([v, message]): [string, (root: string) => void, RegExp] => [
    `a generation record of ${v}`,
    (root) => {
      const db = new DatabaseSync(join(secrets(root), 'state.sqlite'));
      db.exec(`DROP TABLE state; CREATE TABLE state (id, generation, dir); INSERT INTO state VALUES (1, ${v}, '1-0000000000000000')`);
      db.close();
    },
    message,
  ]),
  [
    'two generation records',
    (root) => {
      const db = new DatabaseSync(join(secrets(root), 'state.sqlite'));
      const dir = (db.prepare('SELECT dir FROM state').get() as { dir: string }).dir;
      db.exec(`DROP TABLE state; CREATE TABLE state (id, generation, dir); INSERT INTO state VALUES (1, 1, '${dir}'), (2, 1, '${dir}')`);
      db.close();
    },
    /2 generation records/,
  ],
  ['current names a missing directory', (root) => (rmSync(join(secrets(root), 'current')), symlinkSync('generations/1-ffffffffffffffff', join(secrets(root), 'current'))), /has no/],
  ['current is a directory', (root) => (rmSync(join(secrets(root), 'current')), mkdirSync(join(secrets(root), 'current'))), /not a symbolic link/],
  [
    'current names generation 3 while the record holds generation 1',
    (root) => {
      const c = current(root)!;
      execFileSync('cp', ['-R', c.dir, join(secrets(root), 'generations', '3-0000000000000003')]);
      writeFileSync(join(secrets(root), 'generations', '3-0000000000000003', 'generation'), '3\n');
      rmSync(join(secrets(root), 'current'));
      symlinkSync('generations/3-0000000000000003', join(secrets(root), 'current'));
    },
    /neither the recorded generation 1 nor the next/,
  ],
];
for (const [name, corrupt, message] of CORRUPT) {
  test(
    `${name}: a plain run and a --force run each exit 1 and change nothing`,
    withRoot((root) => {
      assert.equal(run(root).status, 0);
      corrupt(root);
      const before = tree(root);
      for (const args of [[], ['--force']]) {
        const r = run(root, args);
        assert.equal(r.status, 1, `${args.join(' ')}: ${r.stderr}`);
        assert.match(r.stderr, message);
        assertUnchanged(before, root, `${name}, ${args.join(' ') || 'plain'}`);
      }
    }),
  );
}

test('no run in this file printed a private key', () => {
  assert.ok(outputs.length > 0);
  assert.equal(outputs.filter((o) => KEY.test(o)).length, 0);
});
