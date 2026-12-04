import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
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
