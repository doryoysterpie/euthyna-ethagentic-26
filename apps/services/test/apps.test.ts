import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findOrCreateDelivery } from '../src/provider/store.ts';
import { startWorld } from './world.ts';

const SECRET_VALUE = 'ACCT-7731-DISTINCTIVE';
const SECRET_SALT = '0x5a175a175a175a175a175a175a175a175a175a175a175a175a175a175a175a17';

test('the ack route returns the stored acknowledgement byte for byte and no field value or salt', async () => {
  const w = await startWorld();
  try {
    const ackJson = '{"deliveryId":"0xd1","ackedAt":"1800000000"}';
    findOrCreateDelivery(w.providerDb.alpha, '0xd1', () => ({
      orderId: '0x01',
      fieldsJson: JSON.stringify([{ name: 'payee_account_ref', value: SECRET_VALUE, salt: SECRET_SALT }]),
      ackJson,
    }));
    const res = await w.call(`${w.urls.alpha}/deliveries/0xD1/ack`, 'GET');
    assert.equal(res.status, 200);
    assert.equal(res.text, ackJson);
    assert.ok(!res.text.includes(SECRET_VALUE) && !res.text.includes(SECRET_SALT));
    assert.equal((await w.call(`${w.urls.alpha}/deliveries/0xd2/ack`, 'GET')).status, 404);
  } finally {
    w.close();
  }
});

test('the status route reports a stored status, 404 for an unknown order, and the outbound counter', async () => {
  const w = await startWorld();
  try {
    w.vaultDb.prepare("INSERT INTO payables_status VALUES ('0xab', 'HOLD_FOR_MANUAL_CALLBACK', '{}', 5)").run();
    const res = await w.call(`${w.urls.vault}/orders/0xAB/status`, 'GET');
    assert.deepEqual(JSON.parse(res.text), { orderId: '0xab', status: 'HOLD_FOR_MANUAL_CALLBACK', updatedAt: '5' });
    assert.equal((await w.call(`${w.urls.vault}/orders/0xcd/status`, 'GET')).status, 404);
    assert.deepEqual(JSON.parse((await w.call(`${w.urls.vault}/ops/outbound-count`, 'GET')).text), { count: 0, pending: 0, indeterminate: 0 });
  } finally {
    w.close();
  }
});
