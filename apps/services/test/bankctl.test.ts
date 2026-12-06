// bankctl as a command: set-policy writes the validated policy file with mode 0600, create-order
// signs and stores an order in the vault store, show-policy prints the policy file's policy or null,
// and a missing command prints its usage.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { digestOf } from '../src/records/wire.ts';
import { storePath } from '../src/roles.ts';
import { openStore } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { signedRecordJson } from './order-fixture.ts';
import { fixture, scenarioInvoice } from './world.ts';

const BANKCTL = resolve(import.meta.dirname, '../src/vault/bankctl.ts');
const POLICY = { allowedFields: ['vendor_id', 'payee_account_ref'], maxFee: '5000000', mandateTtlSeconds: 3600 };

function setup() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'bankctl-'));
  mkdirSync(join(dataRoot, 'vault'));
  const bankKey = generatePrivateKey();
  const addr = () => privateKeyToAddress(generatePrivateKey());
  const addressesFile = join(dataRoot, 'addresses.json');
  writeFileSync(addressesFile, JSON.stringify({
    bankAuthority: privateKeyToAddress(bankKey), releaseAuthority: addr(), buyerAgent: addr(),
    providers: { alpha: { signer: addr(), payout: addr() }, beta: { signer: addr(), payout: addr() } },
  }));
  const env = {
    ...process.env,
    DATA_DIR: dataRoot,
    BANK_POLICY_FILE: join(dataRoot, 'vault', 'bank-policy.json'),
    ADDRESSES_FILE: addressesFile,
    BANK_AUTHORITY_PRIVATE_KEY: bankKey,
    RECORD_CHAIN_ID: '31337',
    RECORD_VERIFYING_CONTRACT: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  };
  const run = (args: string[], input = '') => spawnSync(process.execPath, [BANKCTL, ...args], { env, input, encoding: 'utf8' });
  return { dataRoot, env, run };
}

test('set-policy writes the validated policy, pretty-printed, with mode 0600, and prints its path', () => {
  const { env, run } = setup();
  const r = run(['set-policy'], JSON.stringify(POLICY));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { policyFile: env.BANK_POLICY_FILE });
  assert.equal(readFileSync(env.BANK_POLICY_FILE, 'utf8'), `${JSON.stringify(POLICY, null, 2)}\n`);
  assert.equal(statSync(env.BANK_POLICY_FILE).mode & 0o777, 0o600);
});

test('set-policy refuses an invalid policy, exits 1 and writes nothing', () => {
  const { env, run } = setup();
  const r = run(['set-policy'], JSON.stringify({ ...POLICY, allowedFields: ['nope'] }));
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'bankctl: policy.allowedFields must be a non-empty list of invoice field names');
  assert.throws(() => statSync(env.BANK_POLICY_FILE));
});

test('create-order signs a Mandate with the bank key and stores the order in the vault store; it prints the id and digest only', () => {
  const { dataRoot, run } = setup();
  assert.equal(run(['set-policy'], JSON.stringify(POLICY)).status, 0);
  const r = run(['create-order'], JSON.stringify(fixture.invoice));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { orderId: `0x${string}`; mandateHash: `0x${string}` };
  assert.deepEqual(Object.keys(out).sort(), ['mandateHash', 'orderId']);
  const db = openStore(storePath(dataRoot, 'vault-release'));
  try {
    const order = readOrder(db, out.orderId);
    assert.ok(order, 'the order is in the vault store');
    assert.equal(order.mandateHash, out.mandateHash);
    assert.equal(digestOf({ name: 'SettlementVault', version: '1', chainId: 31337, verifyingContract: '0x5FbDB2315678afecb367f032d93F642f64180aa3' }, 'Mandate', order.mandate.message), out.mandateHash);
    assert.deepEqual([...order.allowedFields].sort(), [...POLICY.allowedFields].sort());
  } finally {
    db.close();
  }
});

test('no command, or an unknown one, prints the usage and exits 2', () => {
  const { run } = setup();
  for (const args of [[], ['nope']]) {
    const r = run(args);
    assert.equal(r.status, 2);
    assert.equal(r.stderr.trim(), 'usage: bankctl set-policy < policy.json | show-policy | create-order < invoice.json | show-reservation <orderId> | scan <orderId> < text');
  }
});

test('show-policy prints null before any policy is set, and the policy set, field for field, after set-policy', () => {
  const { run } = setup();
  const before = run(['show-policy']);
  assert.equal(before.status, 0, before.stderr);
  assert.equal(before.stdout, 'null\n');
  assert.equal(run(['set-policy'], JSON.stringify(POLICY)).status, 0);
  const after = run(['show-policy']);
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout), POLICY);
});

const MARKER = 'policy-file-marker';

for (const [what, make] of [
  ['a directory', (file: string) => mkdirSync(file)],
  ['unreadable (mode 000)', (file: string) => { writeFileSync(file, JSON.stringify(POLICY)); chmodSync(file, 0o000); }],
] as const) {
  test(`show-policy when the policy file is ${what}: exit 1 with a fixed message, nothing on stdout, never null`, () => {
    const { run, env } = setup();
    make(env.BANK_POLICY_FILE);
    const r = run(['show-policy']);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'bankctl: show-policy: the bank policy file cannot be read\n');
  });
}

for (const [what, text] of [
  ['text that is not JSON', `{"maxFee": "${MARKER}",`],
  ['a policy with an undeclared property', JSON.stringify({ ...POLICY, note: MARKER })],
  ['a policy missing a field', JSON.stringify({ allowedFields: POLICY.allowedFields, maxFee: POLICY.maxFee })],
] as const) {
  test(`show-policy when the policy file holds ${what}: exit 1 with a fixed message, nothing on stdout, nothing quoted`, () => {
    const { run, env } = setup();
    writeFileSync(env.BANK_POLICY_FILE, text);
    const r = run(['show-policy']);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'bankctl: show-policy: the bank policy file does not hold a valid policy\n');
  });
}

test('set-policy refuses a policy with an undeclared property and writes nothing', () => {
  const { run, env } = setup();
  const r = run(['set-policy'], JSON.stringify({ ...POLICY, note: MARKER }));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.ok(!r.stderr.includes(MARKER), 'the policy was quoted');
  assert.equal(existsSync(env.BANK_POLICY_FILE), false);
});

test('show-policy prints the declared fields only, in a fixed order', () => {
  const { run, env } = setup();
  writeFileSync(env.BANK_POLICY_FILE, JSON.stringify({ mandateTtlSeconds: 3600, maxFee: '5000000', allowedFields: POLICY.allowedFields }));
  const r = run(['show-policy']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify(POLICY)}\n`);
});

for (const [what, args, policy, input, said] of [
  ['set-policy given text that is not JSON', ['set-policy'], undefined, '{"maxFee": "bankctl-marker",', 'bankctl: the input is not JSON'],
  ['create-order given an invoice that is not JSON', ['create-order'], POLICY, '{"vendor_name": "bankctl-marker",', 'bankctl: the input is not JSON'],
  ['create-order with a policy file that is not JSON', ['create-order'], '{"maxFee": "bankctl-marker",', '{}', 'bankctl: create-order: the bank policy file does not hold a valid policy'],
] as const) {
  test(`${what}: exit 1 with a fixed message, without quoting the text`, () => {
    const { env, run } = setup();
    if (policy !== undefined) writeFileSync(env.BANK_POLICY_FILE, typeof policy === 'string' ? policy : JSON.stringify(policy));
    const r = run([...args], input);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `${said}\n`);
  });
}

const CONFIG_MARKER = 'bankctlconfigmarker';
for (const [what, change, said] of [
  ['a RECORD_VERIFYING_CONTRACT that is not an address', { RECORD_VERIFYING_CONTRACT: `0x${CONFIG_MARKER}` }, 'bankctl: RECORD_VERIFYING_CONTRACT must be a checksummed or single-case 20-byte hex address'],
  ['a RECORD_VERIFYING_CONTRACT whose mixed case fails its checksum', { RECORD_VERIFYING_CONTRACT: '0x5fbDB2315678afecb367f032d93F642f64180aa3' }, 'bankctl: RECORD_VERIFYING_CONTRACT must be a checksummed or single-case 20-byte hex address'],
  ['no RECORD_CHAIN_ID', { RECORD_CHAIN_ID: undefined }, 'bankctl: RECORD_CHAIN_ID must be set'],
  ['no RECORD_VERIFYING_CONTRACT', { RECORD_VERIFYING_CONTRACT: undefined }, 'bankctl: RECORD_VERIFYING_CONTRACT must be set'],
  ['an addresses file holding a value that is not an address', { ADDRESSES: { bankAuthority: CONFIG_MARKER } }, 'bankctl: the addresses file does not hold the pinned addresses'],
  ['a malformed bank key', { BANK_AUTHORITY_PRIVATE_KEY: CONFIG_MARKER }, 'bankctl: BANK_AUTHORITY_PRIVATE_KEY is missing or malformed'],
  ['a test clock offset that is not an integer', { TEST_CLOCK_OFFSET_SECONDS: CONFIG_MARKER }, 'bankctl: TEST_CLOCK_OFFSET_SECONDS must be an integer number of seconds'],
] as const) {
  test(`create-order with ${what}: exit 1 with a fixed message, nothing quoted, and no vault store created`, () => {
    const { dataRoot, env, run } = setup();
    assert.equal(run(['set-policy'], JSON.stringify(POLICY)).status, 0);
    for (const [k, v] of Object.entries(change)) {
      if (k === 'ADDRESSES') writeFileSync(env.ADDRESSES_FILE, JSON.stringify({ ...JSON.parse(readFileSync(env.ADDRESSES_FILE, 'utf8')), ...(v as object) }));
      else if (v === undefined) delete (env as Record<string, string | undefined>)[k];
      else (env as Record<string, string>)[k] = v as string;
    }
    const r = run(['create-order'], JSON.stringify(fixture.invoice));
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `${said}\n`);
    assert.ok(!r.stderr.includes(CONFIG_MARKER), 'the value was quoted');
    assert.ok(!existsSync(storePath(dataRoot, 'vault-release')), 'the vault store was created');
  });
}

// Standard input is read by parseStrictJson: an integer JSON.parse would round, or a member held
// twice, is refused before anything is signed or stored, with a fixed message quoting nothing.
for (const [what, edit, said] of [
  ['an integer above 2^53 (9007199254740993, which JSON.parse reads as ...992) in a line item', (t: string) => t.replace(/"line_items":\[\{/, '"line_items":[{"quantity":9007199254740993,'), 'bankctl: the JSON text holds an inexact number'],
  ['a member held twice', (t: string) => t.replace(/^\{/, '{"vendor_id":"bankctlmarker",'), 'bankctl: the JSON text holds a duplicate member'],
] as const) {
  test(`create-order with ${what}: exit 1, a fixed message, and no vault store created`, () => {
    const { dataRoot, run } = setup();
    assert.equal(run(['set-policy'], JSON.stringify(POLICY)).status, 0);
    const text = edit(JSON.stringify(fixture.invoice));
    assert.notEqual(text, JSON.stringify(fixture.invoice), 'the edit changed nothing');
    const r = run(['create-order'], text);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `${said}\n`);
    assert.ok(!existsSync(storePath(dataRoot, 'vault-release')), 'the vault store was created');
  });
}

test('set-policy with a mandateTtlSeconds above 2^53: exit 1, a fixed message, and no policy file written', () => {
  const { env, run } = setup();
  const r = run(['set-policy'], JSON.stringify(POLICY).replace('"mandateTtlSeconds":3600', '"mandateTtlSeconds":9007199254740993'));
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'bankctl: the JSON text holds an inexact number\n');
  assert.ok(!existsSync(env.BANK_POLICY_FILE), 'the policy file was written');
});

test('scan finds a planted invoice value and its salt and returns their labels', () => {
  const { dataRoot, run } = setup();
  assert.equal(run(['set-policy'], JSON.stringify(POLICY)).status, 0);
  const created = run(['create-order'], JSON.stringify(scenarioInvoice));
  assert.equal(created.status, 0);
  const { orderId } = JSON.parse(created.stdout);
  const db = openStore(storePath(dataRoot, 'vault-release'));
  const order = readOrder(db, orderId)!;
  db.close();
  const result = run(['scan', orderId], order.invoice.vendor_id + ' ' + order.salts.vendor_id);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.trim() === JSON.stringify({ hits: ['value of vendor_id', 'value salt of vendor_id'] }), 'planted value and salt labels');
});

test('show-reservation reads the stored fields, state and receipt flag', () => {
  const { dataRoot, run } = setup();
  const ack = fixture.records.deliveryAck.message;
  const receipt = fixture.records.releaseReceipt.message;
  const orderId = receipt.orderId;
  assert.equal(run(['show-reservation', orderId]).stdout.trim(), 'null');
  const db = openStore(storePath(dataRoot, 'vault-release'));
  db.prepare(`INSERT INTO reservations
    (order_id, acceptance_hash, release_request_hash, provider_signer, delivery_id, names_json, authorized_at, state)
    VALUES (?, ?, ?, ?, ?, '["vendor_id"]', 1, 'RESERVED')`).run(orderId, receipt.acceptanceHash, receipt.releaseRequestHash,
      fixture.records.beta.message.providerSigner, ack.deliveryId);
  const reserved = run(['show-reservation', orderId]);
  assert.equal(reserved.status, 0);
  assert.ok(reserved.stdout.trim() === JSON.stringify({ state: 'RESERVED', names: ['vendor_id'], hasReceipt: false }), 'reserved row has no receipt');
  db.prepare("UPDATE reservations SET state = 'DELIVERED', ack_json = ?, receipt_json = ? WHERE order_id = ?").run(
    signedRecordJson('DeliveryAck', 'deliveryAck', {}, generatePrivateKey()),
    signedRecordJson('ReleaseReceipt', 'releaseReceipt', {}, generatePrivateKey()), orderId);
  db.close();
  const result = run(['show-reservation', orderId]);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.trim() === JSON.stringify({ state: 'DELIVERED', names: ['vendor_id'], hasReceipt: true }), 'stored reservation summary');
});
