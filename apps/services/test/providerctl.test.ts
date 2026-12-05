// providerctl as a command: it runs only under a provider role, set-policy validates and stores the
// quote policy in that provider's own store, show-policy and check-count print it, and anything else
// prints the usage.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { checkCount, readQuotePolicy } from '../src/provider/store.ts';
import { ROLES, storePath } from '../src/roles.ts';
import { openStore } from '../src/store.ts';

const PROVIDERCTL = resolve(import.meta.dirname, '../src/provider/providerctl.ts');
const POLICY = { fee: '4000000', requiredFields: ['vendor_id', 'payee_account_ref'], quoteTtlSeconds: 600 };

function setup(role: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'providerctl-'));
  for (const dir of ['provalpha', 'provbeta', 'vault']) mkdirSync(join(dataRoot, dir));
  const run = (args: string[], input = '') =>
    spawnSync(process.execPath, [PROVIDERCTL, ...args], { env: { ...process.env, DATA_DIR: dataRoot, SERVICE_ROLE: role }, input, encoding: 'utf8' });
  const read = (command: string) => {
    const r = run([command]);
    assert.equal(r.status, 0, command + ' exit status');
    assert.ok(r.stdout.trim(), command + ' returned empty output');
    assert.ok(!r.stderr, command + ' wrote to stderr');
    return JSON.parse(r.stdout);
  };
  return { dataRoot, run, read };
}

test('under a role other than a provider it refuses with exit 2 and touches no store', () => {
  for (const role of ['vault-release', 'buyer-agent']) {
    const { dataRoot, run } = setup(role);
    const directories = [dataRoot, ...readdirSync(dataRoot).map((name) => join(dataRoot, name))];
    for (const dir of directories) utimesSync(dir, 1, 1);
    const r = run(['show-policy']);
    assert.equal(r.status, 2, role);
    assert.equal(r.stderr.trim(), 'providerctl runs only in a provider container');
    for (const dir of directories) assert.equal(statSync(dir).mtimeMs, 1000, 'a refusal changed a directory');
    for (const any of ROLES) assert.equal(existsSync(storePath(dataRoot, any)), false, any);
  }
});

test('each provider role uses its own store: set-policy stores the policy and prints it, show-policy prints it, check-count prints 0', () => {
  for (const [role, other] of [['provider-alpha', 'provider-beta'], ['provider-beta', 'provider-alpha']] as const) {
    const { dataRoot, run, read } = setup(role);
    assert.equal(read('show-policy'), null);
    const set = run(['set-policy'], JSON.stringify(POLICY));
    assert.equal(set.status, 0, 'set-policy exit status');
    assert.ok(!set.stderr, 'set-policy wrote to stderr');
    assert.deepEqual(JSON.parse(set.stdout), POLICY);
    assert.deepEqual(read('show-policy'), POLICY);
    assert.deepEqual(read('check-count'), { checks: '0' });

    const own = openStore(storePath(dataRoot, role));
    assert.deepEqual(readQuotePolicy(own), POLICY);
    assert.equal(checkCount(own), 0n);
    own.close();
    const theirs = openStore(storePath(dataRoot, other));
    assert.throws(() => readQuotePolicy(theirs), 'the other provider\'s store was not created');
    theirs.close();
  }
});

test('set-policy refuses an invalid policy with exit 1 and leaves no policy', () => {
  const { run } = setup('provider-beta');
  const r = run(['set-policy'], JSON.stringify({ ...POLICY, fee: 'x' }));
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'providerctl: policy.fee must be a decimal string');
  assert.equal(run(['show-policy']).stdout.trim(), 'null');
});

test('no command, or an unknown one, prints the usage and exits 2', () => {
  const { run } = setup('provider-alpha');
  for (const args of [[], ['nope']]) {
    const r = run(args);
    assert.equal(r.status, 2);
    assert.equal(r.stderr.trim(), 'usage: providerctl set-policy < policy.json | show-policy | check-count | deliveries <orderId> | resign-tamper < bundle.json>');
  }
});

test('a malformed deliveries order is refused before opening the store', () => {
  const { run, dataRoot } = setup('provider-beta');
  const r = run(['deliveries', 'private-marker']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'providerctl: deliveries needs an order id');
  assert.equal(r.stdout, '');
  assert.equal(existsSync(storePath(dataRoot, 'provider-beta')), false, 'refusal created a store');
});

test('deliveries returns the requested order fields and counts only its stored results', () => {
  const { dataRoot, run } = setup('provider-beta');
  const id = '0x' + 'ab'.repeat(32);
  assert.equal(run(['check-count']).status, 0);
  const db = openStore(storePath(dataRoot, 'provider-beta'));
  const put = db.prepare('INSERT INTO deliveries (delivery_id, order_id, fields_json, ack_json) VALUES (?, ?, ?, ?)');
  put.run('one', id, '["vendor_id"]', '{}');
  put.run('two', 'another-order', '["different"]', '{}');
  db.prepare('INSERT INTO results (delivery_id, result_json, opening_json) VALUES (?, ?, ?)').run('one', '{}', '{}');
  db.close();
  const r = run(['deliveries', id]);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.trim() === JSON.stringify({ deliveries: [['vendor_id']], results: 1 }), 'order delivery summary');
});

test('refusing a bundle command prints a fixed message and leaves the store unopened', () => {
  const { dataRoot, run } = setup('provider-beta');
  const r = run(['resign-tamper'], 'private-marker');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(existsSync(storePath(dataRoot, 'provider-beta')), false, 'bundle refusal created a store');
  assert.equal(r.stderr.trim(), 'providerctl: bundle refused');
});
