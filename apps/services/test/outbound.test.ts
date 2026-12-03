import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { createOutboundClient, UnknownRouteError } from '../src/vault/outbound.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const ALPHA = '0x00000000000000000000000000000000000a1a1a';
const OUTSIDE = '0x00000000000000000000000000000000000dead0';

let pinned: Server;
let supplied: Server;
let pinnedHits: string[] = [];
let suppliedConnections = 0;

const listen = (s: Server) =>
  new Promise<string>((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

let pinnedUrl = '';
let suppliedUrl = '';
before(async () => {
  pinned = createServer((req, res) => {
    pinnedHits.push(`${req.method} ${req.url}`);
    res.end('{"ok":true}');
  });
  supplied = createServer((_req, res) => res.end('{}'));
  supplied.on('connection', () => suppliedConnections++);
  pinnedUrl = await listen(pinned);
  suppliedUrl = await listen(supplied);
});
after(() => {
  pinned.close();
  supplied.close();
});

function client() {
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  seedRoutes(db, [{ providerSigner: ALPHA, baseUrl: pinnedUrl, payoutAddress: '0x0000000000000000000000000000000000000001' }]);
  pinnedHits = [];
  suppliedConnections = 0;
  return createOutboundClient(db, manualClock(1n));
}

test('a routed call reaches the pinned provider and is counted once', async () => {
  const c = client();
  const res = await c.send(ALPHA, 'POST', '/deliver', { deliveryId: '0x01' });
  assert.equal(res.status, 200);
  assert.deepEqual(pinnedHits, ['POST /deliver']);
  assert.equal(c.count(), 1);
  assert.equal(c.count(ALPHA.toUpperCase().replace('0X', '0x')), 1);
});

test('an unknown signer sends nothing and counts nothing', async () => {
  const c = client();
  await assert.rejects(c.send(OUTSIDE, 'POST', '/deliver', {}), UnknownRouteError);
  assert.equal(c.count(), 0);
  assert.deepEqual(pinnedHits, []);
});

test('a path cannot redirect the call to a supplied address', async () => {
  const c = client();
  const host = suppliedUrl.replace('http:', '');
  await assert.rejects(c.send(ALPHA, 'POST', `${host}/deliver`, {}));
  await assert.rejects(c.send(ALPHA, 'POST', `${suppliedUrl}/deliver`, {}));
  assert.equal(c.count(), 0);
  assert.equal(suppliedConnections, 0);
});
