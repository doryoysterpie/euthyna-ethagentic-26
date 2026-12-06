// The outbound client's two deadlines, asserted at the transport itself.
//
// The mandate deadline: the log row is committed PENDING first, then the clock is read and
// compared with the deadline, and the transport is called next. A log write that takes a second
// (simulated by advancing the clock inside the INSERT) is therefore seen by the deadline read: the
// row is marked REFUSED with that time and nothing leaves. A send that leaves is marked DISPATCHED
// after the transport call, so at the transport the counter does not yet hold it.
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

function rows(db: DatabaseSync): unknown[] {
  const stmt = db.prepare('SELECT id, method, path, sent_at, state FROM outbound_requests ORDER BY id');
  stmt.setReadBigInts(true);
  return stmt.all().map((r) => ({ ...r }));
}

test('a log write that takes a second is seen by the deadline read: the row is REFUSED at that time, no transport call, the counter unchanged', async () => {
  const clock = manualClock(T);
  const db = store();
  const seen: AtTransport[] = [];
  const client = createOutboundClient(slowLogStore(db, clock, 1n), clock, (async () => {
    seen.push({ now: clock.nowSeconds(), counted: client.count() });
    return new Response('{}');
  }) as typeof fetch);
  await assert.rejects(client.send(ALPHA, 'POST', '/deliver', { x: 1 }, { notAfter: T }), DeadlinePassed);
  assert.deepEqual(seen, []);
  assert.equal(client.count(), 0, 'a refused send was counted');
  assert.equal(client.pending(), 0);
  assert.deepEqual(rows(db), [{ id: 1n, method: 'POST', path: '/deliver', sent_at: T + 1n, state: 'REFUSED' }]);
});

test('an on-time send: at the transport the clock is at the deadline and the row is PENDING; after the call it is DISPATCHED with that time', async () => {
  const clock = manualClock(T);
  const db = store();
  const seen: (AtTransport & { pending: number })[] = [];
  const client = createOutboundClient(db, clock, (async () => {
    seen.push({ now: clock.nowSeconds(), counted: client.count(), pending: client.pending() });
    return new Response('{"ok":true}');
  }) as typeof fetch);
  const res = await client.send(ALPHA, 'POST', '/deliver', { x: 1 }, { notAfter: T });
  assert.deepEqual(res, { status: 200, body: '{"ok":true}', sentAt: T });
  assert.deepEqual(seen, [{ now: T, counted: 0, pending: 1 }]);
  assert.equal(client.count(), 1);
  assert.deepEqual(rows(db), [{ id: 1n, method: 'POST', path: '/deliver', sent_at: T, state: 'DISPATCHED' }]);
});

test('a send whose deadline has passed calls no transport, leaves a REFUSED row and the counter unchanged', async () => {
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
  assert.deepEqual(rows(db), [
    { id: 1n, method: 'GET', path: '/health', sent_at: T + 1n, state: 'DISPATCHED' },
    { id: 2n, method: 'POST', path: '/deliver', sent_at: T + 1n, state: 'REFUSED' },
  ]);
});

test('a body that never finishes, from a transport that ignores the abort signal, ends the send with ExchangeTimeout', { timeout: 20_000 }, async () => {
  const clock = manualClock(T);
  const client = createOutboundClient(store(), clock, (async () =>
    new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"par')) }))) as typeof fetch, { timeoutMs: 300 });
  const t0 = performance.now();
  await assert.rejects(client.send(ALPHA, 'GET', '/deliveries/x/ack'), ExchangeTimeout);
  assert.ok(performance.now() - t0 < 10_000, `the send took ${performance.now() - t0} ms`);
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
