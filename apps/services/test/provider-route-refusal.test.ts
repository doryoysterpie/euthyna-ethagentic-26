import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { routesFromAddressesFile } from '../src/vault/routes.ts';

test('a provider without a configured route is refused without echoing its name', t => {
  const directory = mkdtempSync(join(tmpdir(), 'missing-route-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'addresses.json');
  // A valid addresses file (routesFromAddressesFile reads it through loadPinned) and no service
  // address for either provider.
  const word = (c: string) => `0x${c.repeat(40)}`;
  writeFileSync(path, JSON.stringify({ bankAuthority: word('1'), releaseAuthority: word('2'), buyerAgent: word('3'), providers: { alpha: { signer: word('4'), payout: word('5') }, beta: { signer: word('6'), payout: word('7') } } }));
  assert.throws(() => routesFromAddressesFile(path, { 'unmapped-provider-marker': 'http://x' }), error =>
    error instanceof Error && error.message === 'no service address configured for provider',
    'missing route must return a fixed refusal');
});
