import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { migrateVaultStore } from '../src/vault/schema.ts';
import { lookupRoute, recipientMatches, routesFromAddressesFile, seedRoutes } from '../src/vault/routes.ts';

const ALPHA = { signer: '0x00000000000000000000000000000000000A1A1A', payout: '0x00000000000000000000000000000000000A1B0B' };
const BETA = { signer: '0x00000000000000000000000000000000000B2B2B', payout: '0x00000000000000000000000000000000000B2C0C' };
const OUTSIDE = '0x00000000000000000000000000000000000DEAD0';

function store(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  seedRoutes(db, [
    { providerSigner: ALPHA.signer, baseUrl: 'http://provider-alpha:8080', payoutAddress: ALPHA.payout },
    { providerSigner: BETA.signer, baseUrl: 'http://provider-beta:8080', payoutAddress: BETA.payout },
  ]);
  return db;
}

test('a known signer resolves to its fixed service address, whatever the letter case', () => {
  assert.equal(lookupRoute(store(), ALPHA.signer.toLowerCase())?.baseUrl, 'http://provider-alpha:8080');
});

test('an unknown signer has no route and fails the recipient rule', () => {
  const db = store();
  assert.equal(lookupRoute(db, OUTSIDE), undefined);
  assert.equal(recipientMatches(db, OUTSIDE, ALPHA.payout, ALPHA.payout), false);
});

test('the pinned payout address passes; the other provider or an outside address fails', () => {
  const db = store();
  assert.equal(recipientMatches(db, ALPHA.signer, ALPHA.payout, ALPHA.payout), true);
  assert.equal(recipientMatches(db, ALPHA.signer, BETA.payout, BETA.payout), false);
  assert.equal(recipientMatches(db, ALPHA.signer, ALPHA.payout, OUTSIDE), false);
  assert.equal(recipientMatches(db, ALPHA.signer), false);
});

test('an addresses file in the layout keys:generate writes yields one route per provider', () => {
  const a = () => privateKeyToAddress(generatePrivateKey());
  const path = join(mkdtempSync(join(tmpdir(), 'routes-')), 'addresses.json');
  writeFileSync(path, JSON.stringify({ bankAuthority: a(), releaseAuthority: a(), buyerAgent: a(), providers: { alpha: { signer: a(), payout: a() }, beta: { signer: a(), payout: a() } } }));
  const routes = routesFromAddressesFile(path, { alpha: 'http://provider-alpha:8080', beta: 'http://provider-beta:8080' });
  assert.deepEqual(routes.map((r) => r.baseUrl).sort(), ['http://provider-alpha:8080', 'http://provider-beta:8080']);
});

test('replacing the route table drops retired routes and rolls back a failed replacement', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrateVaultStore(db);
  const route = (signer: string) => ({ providerSigner: signer, baseUrl: 'http://local.invalid', payoutAddress: '0x00000000000000000000000000000000000c0c0c' });
  const retired = route('0x00000000000000000000000000000000000e0e0e');
  const active = route('0x00000000000000000000000000000000000a0a0a');
  seedRoutes(db, [retired]);
  seedRoutes(db, [active]);
  assert.ok(lookupRoute(db, retired.providerSigner) === undefined, 'retired route remained');
  assert.deepEqual(lookupRoute(db, active.providerSigner), active);
  assert.throws(() => seedRoutes(db, [retired, retired]), /UNIQUE constraint/);
  assert.ok(lookupRoute(db, retired.providerSigner) === undefined, 'failed replacement left a new route');
  assert.deepEqual(lookupRoute(db, active.providerSigner), active, 'failed replacement lost the active route');
});

// Each exported function reads every address it is given with the one strict reader, so a caller that
// hands it an unparsed string gets no route and no match: a bad mixed-case checksum, the zero address
// and a value that is not an address are refused, and the same address in any single case is accepted.
const ZERO = '0x0000000000000000000000000000000000000000';
/** The checksummed form of `address` with the case of its first letter flipped: not a valid checksum. */
function badChecksum(address: string): string {
  const c = getAddress(address);
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}
const MALFORMED: readonly (readonly [string, (a: string) => string])[] = [
  ['a bad checksum', badChecksum],
  ['the zero address', () => ZERO],
  ['a value that is not an address', () => 'ROUTE-ADDRESS-MARKER'],
];

test('lookupRoute and recipientMatches given a malformed signer or payout: no route and no match', () => {
  const db = store();
  for (const [form, bad] of MALFORMED) {
    assert.equal(lookupRoute(db, bad(ALPHA.signer)), undefined, `lookupRoute: signer as ${form}`);
    assert.equal(recipientMatches(db, bad(ALPHA.signer), ALPHA.payout, ALPHA.payout), false, `recipientMatches: signer as ${form}`);
    assert.equal(recipientMatches(db, ALPHA.signer, bad(ALPHA.payout), ALPHA.payout), false, `recipientMatches: first payout as ${form}`);
    assert.equal(recipientMatches(db, ALPHA.signer, ALPHA.payout, bad(ALPHA.payout)), false, `recipientMatches: second payout as ${form}`);
  }
});

test('lookupRoute and recipientMatches accept the same addresses checksummed, lower case and upper case', () => {
  const db = store();
  for (const form of [getAddress, (a: string) => a.toLowerCase(), (a: string) => `0x${a.slice(2).toUpperCase()}`]) {
    assert.equal(lookupRoute(db, form(ALPHA.signer))?.baseUrl, 'http://provider-alpha:8080');
    assert.equal(recipientMatches(db, form(ALPHA.signer), form(ALPHA.payout), form(ALPHA.payout)), true);
  }
});

// The stored row is read as strictly as the caller's input.
test('a stored route whose payout or signer is malformed or zero is no route and no match, and a stored payout in any single case matches', () => {
  const setPayout = (db: DatabaseSync, value: string) => db.prepare('UPDATE routes SET payout_address = ? WHERE provider_signer = ?').run(value, ALPHA.signer.toLowerCase());
  for (const [form, bad] of MALFORMED) {
    const db = store();
    setPayout(db, bad(ALPHA.payout));
    assert.equal(lookupRoute(db, ALPHA.signer), undefined, `stored payout as ${form}`);
    for (const payout of [ALPHA.payout, bad(ALPHA.payout)]) assert.equal(recipientMatches(db, ALPHA.signer, payout), false, `recipientMatches: stored payout as ${form}`);
    assert.equal(lookupRoute(db, BETA.signer)?.payoutAddress, BETA.payout.toLowerCase(), 'the other route was lost');
    // The query matches the signer's exact text, so only a stand-in store can return another one.
    const row = { provider_signer: bad(ALPHA.signer), base_url: 'http://provider-alpha:8080', payout_address: ALPHA.payout.toLowerCase() };
    const standIn = { prepare: () => ({ get: () => row }) } as unknown as DatabaseSync;
    assert.equal(lookupRoute(standIn, ALPHA.signer), undefined, `stored signer as ${form}`);
  }
  for (const form of [getAddress, (a: string) => a.toLowerCase(), (a: string) => `0x${a.slice(2).toUpperCase()}`]) {
    const db = store();
    setPayout(db, form(ALPHA.payout));
    assert.equal(recipientMatches(db, ALPHA.signer, ALPHA.payout, ALPHA.payout), true);
    assert.equal(recipientMatches(db, ALPHA.signer, BETA.payout), false);
  }
});

test('seedRoutes given a route with a malformed signer or payout: refused, and the table is left as it was', () => {
  const db = store();
  const before = db.prepare('SELECT * FROM routes ORDER BY provider_signer').all();
  for (const [form, bad] of MALFORMED) {
    for (const slot of ['providerSigner', 'payoutAddress'] as const) {
      const routes = [
        { providerSigner: BETA.signer, baseUrl: 'http://provider-beta:8080', payoutAddress: BETA.payout },
        { providerSigner: ALPHA.signer, baseUrl: 'http://provider-alpha:8080', payoutAddress: ALPHA.payout, [slot]: bad(slot === 'providerSigner' ? ALPHA.signer : ALPHA.payout) },
      ];
      assert.throws(() => seedRoutes(db, routes), `seedRoutes: ${slot} as ${form}`);
      assert.deepEqual(db.prepare('SELECT * FROM routes ORDER BY provider_signer').all(), before, `the table changed: ${slot} as ${form}`);
    }
  }
});
