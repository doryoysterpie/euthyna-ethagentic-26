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
  writeFileSync(path, JSON.stringify({ providers: { 'unmapped-provider-marker': { signer: 'signer', payout: 'payout' } } }));
  assert.throws(() => routesFromAddressesFile(path, {}), error =>
    error instanceof Error && error.message === 'no service address configured for provider',
    'missing route must return a fixed refusal');
});
