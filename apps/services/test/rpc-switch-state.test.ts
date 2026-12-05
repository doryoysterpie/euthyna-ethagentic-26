import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startRpcSwitch } from '../scripts/rpc-switch.ts';

test('the switch addresses each numbered endpoint and updates all endpoints together', async t => {
  const sw = await startRpcSwitch('http://127.0.0.1:1', [0, 0]);
  t.after(() => sw.close());
  const states = () => sw.view().map(endpoint => endpoint.state);
  sw.set(2, 'down');
  assert.deepEqual(states(), ['up', 'down']);
  sw.set(1, 'stall');
  assert.deepEqual(states(), ['stall', 'down']);
  sw.set('all', 'up');
  assert.deepEqual(states(), ['up', 'up']);
  assert.throws(() => sw.set(1, 'invalid' as never), { message: 'state must be one of up, down, stall' });
  assert.throws(() => sw.set(3, 'down'), { message: 'endpoint must be 1 to 2 or all' });
  assert.deepEqual(states(), ['up', 'up']);
});

test('setting all states on an empty switch preserves an empty view', async t => {
  const sw = await startRpcSwitch('http://127.0.0.1:1', []);
  t.after(() => sw.close());
  sw.set('all', 'down');
  assert.deepEqual(sw.view(), []);
  assert.throws(() => sw.set(1, 'up'), { message: 'endpoint must be 1 to 0 or all' });
});
