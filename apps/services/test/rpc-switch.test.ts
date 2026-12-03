// The RPC switch on a local Anvil chain: an endpoint that is up forwards, one that is down answers
// 503 and forwards nothing, one that stalls holds the request until the client gives up.
// Needs `anvil` on PATH.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startRpcSwitch, type RpcSwitch } from '../scripts/rpc-switch.ts';
import { startAnvil, type Chain } from './anvil.ts';

let chain: Chain;
let sw: RpcSwitch;

before(async () => {
  chain = await startAnvil();
  sw = await startRpcSwitch(chain.rpcUrl);
});
after(async () => {
  await sw?.close();
  chain?.stop();
});

const chainIdVia = (url: string, signal: AbortSignal | null = null) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal });

test('an endpoint that is up forwards the request and returns the upstream answer', async () => {
  sw.set('all', 'up');
  const before = sw.view()[0]!;
  const r = await chainIdVia(sw.urls[0]!);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { result: string }).result, '0x7a69');
  const after = sw.view()[0]!;
  assert.equal(after.received - before.received, 1);
  assert.equal(after.forwarded - before.forwarded, 1);
});

test('an endpoint switched down answers 503 and forwards nothing, and the others stay up', async () => {
  sw.set('all', 'up');
  sw.set(2, 'down');
  const before = sw.view();
  const r = await chainIdVia(sw.urls[1]!);
  assert.equal(r.status, 503);
  const after = sw.view();
  assert.equal(after[1]!.received - before[1]!.received, 1);
  assert.equal(after[1]!.forwarded - before[1]!.forwarded, 0);
  assert.equal((await chainIdVia(sw.urls[2]!)).status, 200);
  assert.deepEqual(after.map((e) => e.state), ['up', 'down', 'up']);
});

test('an endpoint that stalls never answers and forwards nothing', async () => {
  sw.set('all', 'up');
  sw.set(3, 'stall');
  const before = sw.view()[2]!;
  await assert.rejects(chainIdVia(sw.urls[2]!, AbortSignal.timeout(300)), { name: 'TimeoutError' });
  const after = sw.view()[2]!;
  assert.equal(after.received - before.received, 1);
  assert.equal(after.forwarded - before.forwarded, 0);
});

test('an unknown endpoint or state is refused', () => {
  assert.throws(() => sw.set(4, 'down'), /endpoint must be 1 to 3/);
  assert.throws(() => sw.set(1, 'off' as never), /state must be one of/);
});
