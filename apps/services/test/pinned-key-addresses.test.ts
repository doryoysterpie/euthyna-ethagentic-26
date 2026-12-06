// docker/check-isolation.sh reads the expected key addresses through scripts/pinned-key-addresses.ts,
// so the addresses file is read by loadPinned and parseStrictJson: a member held twice, which
// JSON.parse would take by its last value, fails the check, as does the zero address.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '../scripts/pinned-key-addresses.ts');
const word = (c: string) => `0x${c.repeat(40)}`;
const PINS = { bankAuthority: word('1'), releaseAuthority: word('2'), buyerAgent: word('3'), providers: { alpha: { signer: word('4'), payout: word('5') }, beta: { signer: word('6'), payout: word('7') } } };
const TEXT = JSON.stringify(PINS, null, 2);

function run(text: string, service: string) {
  const path = join(mkdtempSync(join(tmpdir(), 'pinned-keys-')), 'addresses.json');
  writeFileSync(path, text);
  return spawnSync(process.execPath, [script, path, service], { encoding: 'utf8' });
}

for (const [service, line] of [
  ['vault-release', `BANK_AUTHORITY_PRIVATE_KEY=${word('1')} RELEASE_AUTHORITY_PRIVATE_KEY=${word('2')}`],
  ['buyer-agent', `BUYER_AGENT_PRIVATE_KEY=${word('3')}`],
  ['provider-alpha', `PROVIDER_SIGNER_PRIVATE_KEY=${word('4')}`],
  ['provider-beta', `PROVIDER_SIGNER_PRIVATE_KEY=${word('6')}`],
] as const) {
  test(`${service}: one line naming each key variable and its pinned address`, () => {
    const r = run(TEXT, service);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${line}\n`);
  });
}

for (const [what, text] of [
  ['bankAuthority held twice, the first another address', TEXT.replace('"bankAuthority"', `"bankAuthority": "${word('9')}",\n  "bankAuthority"`)],
  ['bankAuthority held twice with one value', TEXT.replace('"bankAuthority"', `"bankAuthority": "${word('1')}",\n  "bankAuthority"`)],
  ['the alpha signer the zero address', TEXT.replace(word('4'), word('0'))],
] as const) {
  test(`an addresses file with ${what}: exit 1 with the fixed message, nothing on stdout`, () => {
    assert.notEqual(text, TEXT, 'the edit did not apply');
    const r = run(text, 'vault-release');
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'pinned-key-addresses: the addresses file does not hold the pinned addresses\n');
  });
}

test('check-isolation.sh reads the expected addresses through pinned-key-addresses.ts, and holds no JSON.parse', () => {
  const sh = readFileSync(resolve(import.meta.dirname, '../../../docker/check-isolation.sh'), 'utf8');
  assert.match(sh, /PINNED_KEYS="\$\(cd "\$\(dirname "\$0"\)\/\.\." && pwd\)\/apps\/services\/scripts\/pinned-key-addresses\.ts"/);
  assert.match(sh, /capture node "\$PINNED_KEYS" docker\/secrets\/addresses\.json "\$svc"/);
  assert.doesNotMatch(sh, /JSON\.parse/);
});
