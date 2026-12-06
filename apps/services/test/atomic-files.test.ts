// Every file a service persists outside SQLite is replaced atomically: written to a new 0600
// temporary file in the same directory, flushed, and renamed over the old one. bankctl set-policy
// is the one such writer. A write refused by the file-size limit (EFBIG) leaves the previous
// policy byte for byte, no temporary file, and an order can still be created from it.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { writeFileAtomic } from '../src/files.ts';
import { ALLOWED, fixture, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const bankctl = resolve(import.meta.dirname, '..', 'src', 'vault', 'bankctl.ts');

function bankEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'atomic-'));
  mkdirSync(join(dir, 'vault'));
  writeFileSync(join(dir, 'addresses.json'), JSON.stringify(w.pinned));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATA_DIR: dir,
    BANK_POLICY_FILE: join(dir, 'vault', 'bank-policy.json'),
    ADDRESSES_FILE: join(dir, 'addresses.json'),
    BANK_AUTHORITY_PRIVATE_KEY: w.keys.bank,
    RECORD_CHAIN_ID: String(w.domain.chainId),
    RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
  };
  delete env.TEST_CLOCK_OFFSET_SECONDS;
  return { dir, env };
}

/** Runs bankctl; with `limited`, under a file-size limit of 0 blocks and SIGXFSZ ignored, so a write fails with EFBIG. */
function run(env: NodeJS.ProcessEnv, command: string, input: unknown, limited = false) {
  const args = limited
    ? ['sh', ['-c', `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, process.execPath, bankctl, command]]
    : [process.execPath, [bankctl, command]];
  return spawnSync(args[0] as string, args[1] as string[], { input: JSON.stringify(input), encoding: 'utf8', env });
}

const policy = (maxFee: string) => ({ allowedFields: ALLOWED, maxFee, mandateTtlSeconds: 3600 });

test('bankctl set-policy refused by the file-size limit: exit 1, the previous policy byte for byte, no temporary file, and create-order still works', () => {
  const { dir, env } = bankEnv();
  const first = run(env, 'set-policy', policy('5000000'));
  assert.equal(first.status, 0, first.stderr);
  const file = env.BANK_POLICY_FILE!;
  const previous = readFileSync(file);
  const listing = readdirSync(join(dir, 'vault')).sort();

  const r = run(env, 'set-policy', policy('6000000'), true);
  assert.equal(r.status, 1, `exit ${r.status} signal ${r.signal}: ${r.stdout}`);
  assert.match(r.stderr, /EFBIG/);
  assert.deepEqual(readFileSync(file), previous, 'the policy file changed');
  assert.deepEqual(readdirSync(join(dir, 'vault')).sort(), listing, 'a file was left beside the policy');

  const order = run(env, 'create-order', fixture.invoice);
  assert.equal(order.status, 0, order.stderr);
  assert.match(order.stdout, /"orderId":"0x[0-9a-f]{64}"/);
});

test('bankctl set-policy over a policy file of mode 0644 leaves the new policy at mode 0600 and no other file', () => {
  const { dir, env } = bankEnv();
  assert.equal(run(env, 'set-policy', policy('5000000')).status, 0);
  chmodSync(env.BANK_POLICY_FILE!, 0o644);
  const r = run(env, 'set-policy', policy('6000000'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statSync(env.BANK_POLICY_FILE!).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(env.BANK_POLICY_FILE!, 'utf8')).maxFee, '6000000');
  assert.deepEqual(readdirSync(join(dir, 'vault')), ['bank-policy.json']);
});

test('writeFileAtomic whose rename fails throws and removes its temporary file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atomic-'));
  const target = join(dir, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'inside'), 'kept');
  assert.throws(() => writeFileAtomic(target, 'new'), /EISDIR|ENOTEMPTY|EEXIST|EPERM/);
  assert.deepEqual(readdirSync(dir), ['target']);
  assert.equal(readFileSync(join(target, 'inside'), 'utf8'), 'kept');
});
