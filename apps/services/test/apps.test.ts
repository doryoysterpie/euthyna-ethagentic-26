import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { providerApp } from '../src/provider/app.ts';
import { findOrCreateDelivery, migrateProviderStore } from '../src/provider/store.ts';
import { vaultApp } from '../src/vault/app.ts';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const SECRET_VALUE = 'ACCT-7731-DISTINCTIVE';
const SECRET_SALT = '0x5a175a175a175a175a175a175a175a175a175a175a175a175a175a175a175a17';

test('the ack route returns the stored acknowledgement byte for byte and no field value or salt', async () => {
  const db = new DatabaseSync(':memory:');
  migrateProviderStore(db);
  const ackJson = '{"deliveryId":"0xd1","ackedAt":"1800000000"}';
  findOrCreateDelivery(db, '0xd1', () => ({
    orderId: '0x01',
    fieldsJson: JSON.stringify([{ name: 'payee_account_ref', value: SECRET_VALUE, salt: SECRET_SALT }]),
    ackJson,
  }));
  const app = providerApp({ name: 'alpha', db, clock: manualClock(0n) });
  const res = await app.request('/deliveries/0xD1/ack');
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.equal(body, ackJson);
  assert.ok(!body.includes(SECRET_VALUE) && !body.includes(SECRET_SALT));
  assert.equal((await app.request('/deliveries/0xd2/ack')).status, 404);
});

test('the bank-side status route reports a stored status and 404 for an unknown order', async () => {
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  db.prepare("INSERT INTO payables_status VALUES ('0xab', 'HOLD_FOR_MANUAL_CALLBACK', '{}', 5)").run();
  const clock = manualClock(0n);
  const app = vaultApp({ db, clock, outbound: createOutboundClient(db, clock) });
  const res = await app.request('/orders/0xAB/status');
  assert.deepEqual(await res.json(), { orderId: '0xab', status: 'HOLD_FOR_MANUAL_CALLBACK', updatedAt: 5 });
  assert.equal((await app.request('/orders/0xcd/status')).status, 404);
  assert.deepEqual(await (await app.request('/ops/outbound-count')).json(), { count: 0 });
});
