// The outbound client's two deadlines, asserted at the transport itself.
//
// The mandate deadline: the clock is read after the log row is written, in the same transaction,
// and the transport is called once it commits. A store whose log write takes a second (simulated by advancing the clock inside
// the INSERT) cannot carry a send past the deadline, and a refused send leaves the counter as it was.
//
// The exchange deadline: one abort deadline covers the response and its body. A body that never
// finishes, from a stub that ignores the abort signal or from a real server that stalls mid-body,
// ends the send with ExchangeTimeout.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { createOutboundClient, DeadlinePassed, ExchangeTimeout } from '../src/vault/outbound.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const ALPHA = '0x00000000000000000000000000000000000a1a1a';
const T = 1_000n;

function store(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  seedRoutes(db, [{ providerSigner: ALPHA, baseUrl: 'http://provider.test', payoutAddress: '0x0000000000000000000000000000000000000001' }]);
  return db;
}

/** A store whose outbound log INSERT advances the clock by `seconds`, as a write held by a lock would. */
function slowLogStore(db: DatabaseSync, clock: ReturnType<typeof manualClock>, seconds: bigint): DatabaseSync {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'prepare') {
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      }
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!/^\s*INSERT INTO outbound_requests/i.test(sql)) return stmt;
        return new Proxy(stmt, {
          get(s, p, r) {
            if (p !== 'run') return typeof Reflect.get(s, p, r) === 'function' ? Reflect.get(s, p, r).bind(s) : Reflect.get(s, p, r);
            return (...args: unknown[]) => {
              clock.advance(seconds);
              return (s.run as (...a: unknown[]) => unknown)(...args);
            };
          },
        });
      };
    },
  });
}

interface AtTransport { now: bigint; counted: number }

test('a log write that takes a second after the deadline read cannot carry the send past the deadline; the counter matches the sends', async () => {
  const clock = manualClock(T);
  const db = store();
  const seen: AtTransport[] = [];
  const client = createOutboundClient(slowLogStore(db, clock, 1n), clock, (async () => {
    seen.push({ now: clock.nowSeconds(), counted: client.count() });
    return new Response('{}');
  }) as typeof fetch);
  let refused = false;
  try {
    await client.send(ALPHA, 'POST', '/deliver', { x: 1 }, { notAfter: T });
  } catch (err) {
    refused = err instanceof DeadlinePassed;
    if (!refused) throw err;
  }
  for (const s of seen) assert.ok(s.now <= T, `the transport was called at ${s.now}, after the deadline ${T}`);
  assert.ok(refused, 'the send was not refused');
  assert.equal(seen.length, 0);
  assert.equal(client.count(), 0, 'a refused send was counted');
});

test('an on-time send: at the transport the clock is at or before the deadline and the counter already holds this send', async () => {
  const clock = manualClock(T);
  const db = store();
  const seen: AtTransport[] = [];
  const client = createOutboundClient(db, clock, (async () => {
    seen.push({ now: clock.nowSeconds(), counted: client.count() });
    return new Response('{"ok":true}');
  }) as typeof fetch);
  const res = await client.send(ALPHA, 'POST', '/deliver', { x: 1 }, { notAfter: T });
  assert.deepEqual(res, { status: 200, body: '{"ok":true}' });
  assert.deepEqual(seen, [{ now: T, counted: 1 }]);
  assert.deepEqual(db.prepare('SELECT method, path, sent_at FROM outbound_requests').all().map((r) => ({ ...r })), [{ method: 'POST', path: '/deliver', sent_at: Number(T) }]);
});

test('a send whose deadline has passed calls no transport and leaves the counter unchanged', async () => {
  const clock = manualClock(T + 1n);
  const db = store();
  let calls = 0;
  const client = createOutboundClient(db, clock, (async () => {
    calls++;
    return new Response('{}');
  }) as typeof fetch);
  await client.send(ALPHA, 'GET', '/health');
  await assert.rejects(client.send(ALPHA, 'POST', '/deliver', { x: 1 }, { notAfter: T }), DeadlinePassed);
  assert.equal(calls, 1);
  assert.equal(client.count(), 1);
});

test('a body that never finishes, from a transport that ignores the abort signal, ends the send with ExchangeTimeout', { timeout: 20_000 }, async () => {
  const clock = manualClock(T);
  const client = createOutboundClient(store(), clock, (async () =>
    new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"par')) }))) as typeof fetch, { timeoutMs: 300 });
  const t0 = Date.now();
  await assert.rejects(client.send(ALPHA, 'GET', '/deliveries/x/ack'), ExchangeTimeout);
  assert.ok(Date.now() - t0 < 10_000, `the send took ${Date.now() - t0} ms`);
});

let stalling: Server;
let stallingUrl = '';
let closedSockets = 0;
before(async () => {
  stalling = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');
    res.on('close', () => closedSockets++);
  });
  stallingUrl = await new Promise<string>((ok) => stalling.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(stalling.address() as AddressInfo).port}`)));
});
after(() => stalling.close());

test('a real server that sends headers and part of a body, then stalls: ExchangeTimeout, and the connection is aborted', { timeout: 20_000 }, async () => {
  const clock = manualClock(T);
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  seedRoutes(db, [{ providerSigner: ALPHA, baseUrl: stallingUrl, payoutAddress: '0x0000000000000000000000000000000000000001' }]);
  const client = createOutboundClient(db, clock, fetch, { timeoutMs: 300 });
  await assert.rejects(client.send(ALPHA, 'GET', '/deliveries/x/ack'), ExchangeTimeout);
  for (let i = 0; i < 100 && closedSockets === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(closedSockets, 1, 'the stalled response was not aborted');
});
