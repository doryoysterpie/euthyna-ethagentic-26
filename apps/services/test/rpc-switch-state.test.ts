import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, Server, type ServerResponse } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { startControl, startRpcSwitch } from '../scripts/rpc-switch.ts';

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

test('the control server reports both states, changes the requested endpoint and refuses other routes', async t => {
  const sw = await startRpcSwitch('http://127.0.0.1:1', [0, 0]);
  t.after(() => sw.close());
  const server = await startControl(sw, 0);
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.ok(address.address === '127.0.0.1', 'the control listener must bind to IPv4 loopback');
  const control = 'http://127.0.0.1:' + address.port;
  const initial = sw.urls.map(url => ({ url, state: 'up', received: 0, forwarded: 0 }));
  const changed = initial.map((endpoint, i) => i === 1 ? { ...endpoint, state: 'down' } : endpoint);
  const change = JSON.stringify({ endpoint: 2, state: 'down' });
  const refusedChange = JSON.stringify({ endpoint: 1, state: 'stall' });

  async function check(method: string, path: string, status: number, expected: unknown, body?: string) {
    const response = await fetch(control + path, { method, body: body ?? null, signal: AbortSignal.timeout(5000) });
    assert.ok(response.status === status, method + ' ' + path + ' returned the wrong status');
    assert.ok(response.headers.get('content-type') === 'application/json', 'control response must identify JSON');
    assert.ok(isDeepStrictEqual(await response.json(), expected), method + ' ' + path + ' returned the wrong body');
  }

  await check('GET', '/state', 200, initial);
  await check('POST', '/set', 200, changed, change);
  await check('POST', '/set', 400, { error: 'state must be one of up, down, stall' }, 'null');
  for (const [method, path] of [['POST', '/state'], ['GET', '/set'], ['GET', '/unknown'], ['POST', '/unknown']] as const) {
    await check(method, path, 404, { error: 'not found' }, method === 'POST' ? refusedChange : undefined);
  }
  await check('GET', '/state', 200, changed);
});

test('the command prints the control reply and propagates a refused state change', async t => {
  const requests: Array<{ method: string | undefined; path: string | undefined; body: string }> = [];
  const control = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, body });
    const accepted = requests.length < 4;
    res.writeHead(accepted ? 200 : 400).end(accepted ? '  []  ' : '{"error":"refused"}');
  });
  control.listen(0, '127.0.0.1');
  await once(control, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    control.close(error => error ? reject(error) : resolve());
    control.closeAllConnections();
  }));
  const address = control.address();
  assert.ok(address && typeof address !== 'string');
  const script = fileURLToPath(new URL('../scripts/rpc-switch.ts', import.meta.url));

  for (const [args, method, path, expected, code] of [
    [['show'], 'GET', '/state', null, 0],
    [['set', '2', 'down'], 'POST', '/set', { endpoint: 2, state: 'down' }, 0],
    [['set', 'all', 'up'], 'POST', '/set', { endpoint: 'all', state: 'up' }, 0],
    [['set', '8', 'down'], 'POST', '/set', { endpoint: 8, state: 'down' }, 1],
  ] as const) {
    const count = requests.length;
    const result = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>(resolve => {
      execFile(process.execPath, [script, ...args, '--control', String(address.port)], { timeout: 10000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code ?? null : 0, stdout, stderr }));
    });
    assert.ok(requests.length === count + 1, 'command must reach the control server once');
    const request = requests[count]!;
    assert.ok(request.method === method && request.path === path, 'command used the wrong control route');
    assert.ok(expected ? isDeepStrictEqual(JSON.parse(request.body), expected) : request.body === '', 'command sent the wrong state change');
    assert.ok(result.code === code, 'command exit did not match the response');
    assert.ok(result.stdout === (code ? '{"error":"refused"}\n' : '[]\n'), 'command did not print the control reply');
    assert.ok(result.stderr === '', 'unexpected command error output');
  }
});

test('invalid commands and a missing upstream exit with their usage message', async () => {
  const script = fileURLToPath(new URL('../scripts/rpc-switch.ts', import.meta.url));
  for (const [command, message] of [
    ['unknown-command', 'usage: rpc-switch.ts <serve|set|show> (see the header of this file)'],
    ['serve', 'serve requires --upstream URL'],
  ] as const) {
    const result = await new Promise<{ code: number | string; stdout: string; stderr: string }>(resolve => {
      execFile(process.execPath, [script, command, '--control', '0', '--ports', '0'], { timeout: 5000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    });
    assert.ok(result.code === 2, 'invalid invocation must exit 2');
    assert.ok(result.stdout === '', 'invalid invocation wrote a success response');
    assert.ok(result.stderr === message + '\n', 'invalid invocation must print its fixed diagnostic');
  }
});

test('a switched-down endpoint returns its fixed plain-text response', async t => {
  const sw = await startRpcSwitch('http://127.0.0.1:1', [0]);
  t.after(() => sw.close());
  sw.set(1, 'down');
  const response = await fetch(sw.urls[0]!, { method: 'POST', body: 'sample', signal: AbortSignal.timeout(5000) });
  assert.ok(response.status === 503, 'down endpoint must return 503');
  assert.ok(response.headers.get('content-type') === 'text/plain', 'down endpoint must identify plain text');
  assert.ok(await response.text() === 'endpoint switched down\n', 'down endpoint must return its fixed response');
  const [endpoint] = sw.view();
  assert.ok(endpoint?.received === 1 && endpoint.forwarded === 0, 'down request must be counted once and stay local');
});


test('serve reports the control setting and both listening endpoints', async () => {
  const script = fileURLToPath(new URL('../scripts/rpc-switch.ts', import.meta.url));
  const child = spawn(process.execPath, [script, 'serve', '--upstream', 'http://127.0.0.1:1', '--control', '0', '--ports', '0,0'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, 'close');
  try {
    const ready = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10000) }).then(([line]) => String(line)),
      once(child.stderr, 'data').then(() => undefined),
      closed.then(() => undefined),
    ]);
    assert.ok(ready, 'serve failed to report its listeners');
    const reported = JSON.parse(ready);
    assert.ok(typeof reported.control === 'string' && new URL(reported.control).hostname === '127.0.0.1', 'serve must announce its control address');
    assert.ok(Array.isArray(reported.endpoints) && reported.endpoints.length === 2, 'serve must report both requested endpoints');
    const urls = new Set<string>();
    for (const endpoint of reported.endpoints) {
      const url = new URL(endpoint.url);
      assert.ok(url.hostname === '127.0.0.1' && Number(url.port) > 0, 'serve must announce a loopback listener');
      assert.ok(endpoint.state === 'up' && endpoint.received === 0 && endpoint.forwarded === 0, 'serve must announce the initial state');
      urls.add(url.href);
    }
    assert.equal(urls.size, 2, 'serve must start distinct listeners');
    for (const url of urls) {
      const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 502, 'the announced listener must answer');
      await response.body?.cancel();
    }
  } finally {
    lines.close();
    child.kill();
    await closed;
  }
});


test('serve reports an occupied endpoint through its command error handler', async t => {
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => new Promise<void>(resolve => occupied.close(() => resolve())));
  const address = occupied.address();
  assert.ok(address && typeof address !== 'string');
  const script = fileURLToPath(new URL('../scripts/rpc-switch.ts', import.meta.url));
  const result = await new Promise<{ code: number | string; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [script, 'serve', '--upstream', 'http://127.0.0.1:1', '--ports', String(address.port), '--control', '0'],
      { timeout: 10000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  assert.ok(result.code === 2, 'a bind failure must exit through the command error handler');
  assert.ok(result.stdout === '', 'a refused listener must not print a startup record');
  assert.ok(result.stderr.includes('EADDRINUSE'), 'the command must report the bind failure');
});

test('each RPC listener and its control bind only the loopback address', async t => {
  const listen = t.mock.method(Server.prototype, 'listen');
  const sw = await startRpcSwitch('http://127.0.0.1:1', [0, 0, 0]);
  t.after(() => sw.close());
  const control = await startControl(sw, 0);
  t.after(() => new Promise<void>(resolve => control.close(() => resolve())));
  const addresses = listen.mock.calls.map(call => {
    const address = (call.this as Server).address();
    return typeof address === 'object' && address !== null ? address.address : undefined;
  });
  assert.deepEqual(addresses, Array(4).fill('127.0.0.1'), 'listener bound outside loopback');
});

test('closing the switch destroys every held response', { timeout: 15000 }, async t => {
  const listen = t.mock.method(Server.prototype, 'listen');
  const sw = await startRpcSwitch('http://127.0.0.1:1', [0, 0]);
  t.after(() => sw.close());
  sw.set('all', 'stall');
  const requests = listen.mock.calls.map(call => once(call.this as Server, 'request'));
  const clients = sw.urls.map(url => fetch(url, { method: 'POST', body: '{}' }).then(() => true, () => false));
  const spies = await Promise.all(requests.map(async request => {
    const [incoming, response] = await request;
    if (!incoming.readableEnded) await once(incoming, 'end');
    return t.mock.method(response as ServerResponse, 'destroy');
  }));
  await nextTurn();
  assert.deepEqual(sw.view().map(endpoint => endpoint.received), [1, 1], 'each stalled request reached its listener');
  await sw.close();
  assert.deepEqual(spies.map(spy => spy.mock.callCount()), [1, 1], 'held response was not destroyed');
  assert.deepEqual(await Promise.all(clients), [false, false]);
});
