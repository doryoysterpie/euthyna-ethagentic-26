// A gate over the source tree: an address taken from input is read only by the one strict reader,
// strictAddress (packages/shared/src/address.ts), which refuses a bad mixed-case checksum and zero.
// Any other source file that calls getAddress, isAddress or checksumAddress, or matches 40 hex digits
// with a pattern of its own, fails this test. The scan covers every tracked .ts, .tsx, .js and .mjs
// file under apps, packages and docker, except tests and test helpers, build output and the reader.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../../..');
const READER = 'packages/shared/src/address.ts';
const FORBIDDEN: readonly (readonly [string, RegExp])[] = [
  ['getAddress', /\bgetAddress\s*\(/],
  ['isAddress', /\bisAddress\s*\(/],
  ['checksumAddress', /\bchecksumAddress\s*\(/],
  ['a 40-hex-digit pattern', /\{40\}/],
];

export function sourceFiles(root: string): string[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'apps', 'packages', 'docker'], { cwd: root, encoding: 'utf8' });
  return listed
    .split('\0')
    .filter((p) => /\.(ts|tsx|js|mjs)$/.test(p))
    .filter((p) => !/(^|\/)(test|tests|dist|node_modules|\.build)\//.test(p) && !/\.test\.[a-z]+$/.test(p))
    .filter((p) => p !== READER);
}

export function addressReadersOutsideTheReader(root: string): string[] {
  const found: string[] = [];
  for (const path of sourceFiles(root)) {
    readFileSync(resolve(root, path), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        for (const [what, pattern] of FORBIDDEN) if (pattern.test(line)) found.push(`${path}:${i + 1} ${what}`);
      });
  }
  return found;
}

test('the scan reads the source tree: it lists the strict reader\'s callers and finds a planted getAddress', () => {
  const files = sourceFiles(ROOT);
  assert.ok(files.includes('apps/services/src/chain/settle.ts'), 'settle.ts is not scanned');
  assert.ok(files.includes('packages/verifier/src/input.ts'), 'the verifier parser is not scanned');
  assert.ok(!files.includes(READER), 'the strict reader itself is scanned');
  for (const [what, pattern] of FORBIDDEN) {
    const planted = { getAddress: 'getAddress(value)', isAddress: 'isAddress(value, { strict: false })', checksumAddress: 'checksumAddress(value)', 'a 40-hex-digit pattern': '/^0x[0-9a-f]{40}$/' }[what]!;
    assert.ok(pattern.test(planted), `the ${what} pattern misses ${planted}`);
  }
  assert.ok(!FORBIDDEN.some(([, p]) => p.test('await node.wallet.getAddresses()')), 'getAddresses is not an address reader');
});

test('no source file reads an address except through strictAddress', () => {
  assert.deepEqual(addressReadersOutsideTheReader(ROOT), []);
});
