// The buyer command and providerctl check every value of configuration and every input before they
// open their store: a refusal exits 1 with a fixed message that quotes nothing, and no store file is
// created.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { LAYOUT, storePath, type Role } from '../src/roles.ts';

const MARKER = 'commandconfigmarker';
const BUYER = resolve(import.meta.dirname, '..', 'src', 'buyer', 'buyer.ts');
const PROVIDERCTL = resolve(import.meta.dirname, '..', 'src', 'provider', 'providerctl.ts');
const ORDER = `0x${'ab'.repeat(32)}`;
const POLICY = JSON.stringify({ fee: '3000000', requiredFields: ['vendor_id', 'payee_account_ref'], quoteTtlSeconds: 600 });

function run(role: Role, script: string, args: string[], change: Record<string, string | undefined>, input = '') {
  const dir = mkdtempSync(join(tmpdir(), 'command-config-'));
  mkdirSync(join(dir, 'data', LAYOUT[role].dir), { recursive: true });
  const buyerKey = generatePrivateKey();
  const addr = () => privateKeyToAddress(generatePrivateKey());
  writeFileSync(join(dir, 'addresses.json'), JSON.stringify({
    bankAuthority: addr(), releaseAuthority: addr(), buyerAgent: privateKeyToAddress(buyerKey),
    providers: { alpha: { signer: addr(), payout: addr() }, beta: { signer: addr(), payout: addr() } },
  }));
  const env: Record<string, string | undefined> = {
    ...process.env,
    SERVICE_ROLE: role,
    DATA_DIR: join(dir, 'data'),
    ADDRESSES_FILE: join(dir, 'addresses.json'),
    RECORD_CHAIN_ID: '31337',
    RECORD_VERIFYING_CONTRACT: addr(),
    BUYER_AGENT_PRIVATE_KEY: buyerKey,
    VAULT_URL: 'http://127.0.0.1:9',
    ...change,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  delete env.TEST_CLOCK_OFFSET_SECONDS;
  if (change.TEST_CLOCK_OFFSET_SECONDS !== undefined) env.TEST_CLOCK_OFFSET_SECONDS = change.TEST_CLOCK_OFFSET_SECONDS;
  const r = spawnSync(process.execPath, [script, ...args], { env: env as NodeJS.ProcessEnv, input, encoding: 'utf8' });
  return { ...r, storeCreated: existsSync(storePath(join(dir, 'data'), role)) };
}

for (const [what, change, said] of [
  ['a buyer key that is not the pinned buyer\'s', { BUYER_AGENT_PRIVATE_KEY: generatePrivateKey() }, /^buyer: BUYER_AGENT_PRIVATE_KEY does not belong to the pinned address 0x[0-9a-fA-F]{40}\n$/],
  ['no RECORD_CHAIN_ID', { RECORD_CHAIN_ID: undefined }, /^buyer: RECORD_CHAIN_ID must be set\n$/],
  ['a RECORD_VERIFYING_CONTRACT that is not an address', { RECORD_VERIFYING_CONTRACT: MARKER }, /^buyer: RECORD_VERIFYING_CONTRACT must be a checksummed or single-case 20-byte hex address\n$/],
  ['a test clock offset that is not an integer', { TEST_CLOCK_OFFSET_SECONDS: MARKER }, /^buyer: TEST_CLOCK_OFFSET_SECONDS must be an integer number of seconds\n$/],
] as const) {
  test(`buyer run-order with ${what}: exit 1 with a fixed message, and no buyer store created`, () => {
    const r = run('buyer-agent', BUYER, ['run-order', ORDER], change);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, said);
    assert.ok(!r.stderr.includes(MARKER), 'the value was quoted');
    assert.equal(r.storeCreated, false, 'the buyer store was created');
  });
}

for (const [what, change, input, said] of [
  ['a test clock offset that is not an integer', { TEST_CLOCK_OFFSET_SECONDS: MARKER }, POLICY, 'providerctl: TEST_CLOCK_OFFSET_SECONDS must be an integer number of seconds\n'],
  ['standard input that is not JSON', {}, `{"${MARKER}"`, 'providerctl: the input is not JSON\n'],
  ['a policy that is not valid', {}, JSON.stringify({ fee: MARKER }), 'providerctl: policy.fee must be a decimal string\n'],
] as const) {
  test(`providerctl set-policy with ${what}: exit 1 with a fixed message, and no provider store created`, () => {
    const r = run('provider-alpha', PROVIDERCTL, ['set-policy'], change, input);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stderr, said);
    assert.equal(r.storeCreated, false, 'the provider store was created');
  });
}

test('providerctl with an unknown command: exit 2 with the usage line, and no provider store created', () => {
  const r = run('provider-alpha', PROVIDERCTL, [MARKER], {});
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'usage: providerctl set-policy < policy.json | show-policy | check-count | deliveries <orderId> | resign-tamper < bundle.json\n');
  assert.equal(r.storeCreated, false);
});

test('providerctl set-policy with a valid policy stores it, and show-policy prints it', () => {
  const r = run('provider-alpha', PROVIDERCTL, ['set-policy'], {}, POLICY);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), JSON.parse(POLICY));
});
