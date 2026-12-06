import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { getAddress } from 'viem';
import { createOutboundClient, UnknownRouteError } from '../src/vault/outbound.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const ALPHA = '0x00000000000000000000000000000000000a1a1a';
const OUTSIDE = '0x00000000000000000000000000000000000dead0';

let pinned: Server;
let supplied: Server;
let pinnedHits: string[] = [];
let suppliedConnections = 0;
let pinnedConnections = 0;
let pinnedConnectionHeaders: (string | undefined)[] = [];

const listen = (s: Server) =>
  new Promise<string>((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

let pinnedUrl = '';
let suppliedUrl = '';
before(async () => {
  pinned = createServer((req, res) => {
    pinnedHits.push(`${req.method} ${req.url}`);
    pinnedConnectionHeaders.push(req.headers.connection);
    if (req.url === '/moved') res.writeHead(307, { location: '/deliver' }).end();
    else res.end('{"ok":true}');
  });
  // Idle connections would be kept for a minute, so a pooled transport would reuse one.
  pinned.keepAliveTimeout = 60_000;
  pinned.on('connection', () => pinnedConnections++);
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
  pinnedConnections = 0;
  pinnedConnectionHeaders = [];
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

// send and count read the signer they are given with the one strict reader. A bad mixed-case checksum,
// zero or a value that is not an address is refused with a fixed message that never quotes the value;
// nothing is sent or logged.
const SIGNER_MARKER = 'OUTBOUND-SIGNER-MARKER-7c4';
/** ALPHA's checksummed form with the case of its first letter flipped: not a valid checksum. */
function badChecksum(address: string): string {
  const c = getAddress(address);
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}
test('send and count given a malformed signer: refused with a fixed message, and nothing is sent or logged', async () => {
  const c = client();
  for (const [form, bad] of [['a bad checksum', badChecksum(ALPHA)], ['zero', `0x${'0'.repeat(40)}`], ['a marker', SIGNER_MARKER]] as const) {
    await assert.rejects(c.send(bad, 'POST', '/deliver', {}), (err: unknown) => err instanceof UnknownRouteError && err.message === 'the provider signer is not an address', `send: ${form}`);
    assert.throws(() => c.count(bad), (err: unknown) => err instanceof Error && err.message === 'the provider signer is not an address', `count: ${form}`);
  }
  await assert.rejects(c.send(OUTSIDE, 'POST', '/deliver', {}), (err: unknown) => err instanceof UnknownRouteError && err.message === 'no route for the provider signer');
  assert.equal(c.count(), 0);
  assert.equal(c.pending(), 0);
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

test('the default transport opens a new connection for every send and asks the provider to close it; no idle connection is reused', async () => {
  const c = client();
  for (let i = 0; i < 3; i++) {
    const res = await c.send(ALPHA, 'POST', '/deliver', { deliveryId: '0x01' });
    assert.equal(res.status, 200);
    assert.equal(res.body, '{"ok":true}');
  }
  assert.deepEqual(pinnedHits, ['POST /deliver', 'POST /deliver', 'POST /deliver']);
  assert.equal(pinnedConnections, 3, 'connections opened for three sends');
  assert.deepEqual(pinnedConnectionHeaders, ['close', 'close', 'close']);
});

test('the default transport refuses a redirect and does not follow it', async () => {
  const c = client();
  await assert.rejects(c.send(ALPHA, 'GET', '/moved'), (err: unknown) => err instanceof TypeError && err.message === 'outbound redirect refused');
  assert.deepEqual(pinnedHits, ['GET /moved']);
});
