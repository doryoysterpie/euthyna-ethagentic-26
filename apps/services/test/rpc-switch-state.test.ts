import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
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

test('a failed upstream request returns a fixed plain-text response', async t => {
  let received = 0;
  const upstream = createServer(req => { received++; req.socket.destroy(); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>(resolve => {
    upstream.closeAllConnections();
    upstream.close(() => resolve());
  }));
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const sw = await startRpcSwitch('http://127.0.0.1:' + address.port, [0]);
  t.after(() => sw.close());
  const response = await fetch(sw.urls[0]!, {
    method: 'POST', body: 'synthetic-input', signal: AbortSignal.timeout(5000),
  });
  assert.equal(received, 1, 'upstream failure checkpoint missing');
  assert.equal(response.status, 502, 'upstream failure status changed');
  assert.equal(response.headers.get('content-type'), 'text/plain', 'failure response media type changed');
  assert.ok(await response.text() === 'upstream unreachable\n', 'failure response text changed');
  assert.equal(sw.view()[0]!.forwarded, 0, 'unanswered request counted as forwarded');
});

test('the switch preserves upstream status, binary bytes and the declared or default media type', async t => {
  const bytes = Uint8Array.of(0, 128, 255);
  let received = 0;
  const upstream = createServer((_req, res) => {
    received++;
    if (received === 1) res.setHeader('content-type', 'application/octet-stream');
    res.writeHead(429).end(bytes);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>(resolve => {
    upstream.closeAllConnections();
    upstream.close(() => resolve());
  }));
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const sw = await startRpcSwitch('http://127.0.0.1:' + address.port, [0]);
  t.after(() => sw.close());
  for (const type of ['application/octet-stream', 'application/json']) {
    const response = await fetch(sw.urls[0]!, { method: 'POST', signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 429, 'upstream status changed');
    assert.equal(response.headers.get('content-type'), type, 'upstream media type changed');
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), 'upstream body changed');
  }
  assert.equal(received, 2, 'both upstream responses must be read');
  assert.equal(sw.view()[0]!.forwarded, 2);
});
