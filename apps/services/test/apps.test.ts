import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFields } from '../src/provider/parsers.ts';
import { findOrCreateDelivery } from '../src/provider/store.ts';
import { storedSigned } from '../src/store.ts';
import { signedRecordJson } from './order-fixture.ts';
import { startWorld } from './world.ts';

const SECRET_VALUE = 'ACCT-7731-DISTINCTIVE';
const SECRET_SALT = '0x5a175a175a175a175a175a175a175a175a175a175a175a175a175a175a175a17';

test('the ack route returns the stored acknowledgement as the record parser reads it, and no field value or salt', async () => {
  const w = await startWorld();
  try {
    const ackJson = signedRecordJson('DeliveryAck', 'deliveryAck', { ackedAt: 1_800_000_000n }, w.keys.alpha);
    findOrCreateDelivery(w.providerDb.alpha, '0xd1', () => ({
      orderId: `0x${'01'.repeat(32)}`,
      fields: { quoteHash: `0x${'aa'.repeat(32)}`, fields: parseFields([{ index: 8, name: 'payee_account_ref', value: SECRET_VALUE, fieldValueSalt: SECRET_SALT }]) },
      ack: storedSigned('DeliveryAck', ackJson),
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
