// verifyctl's JSON reader, its manifest and bundle parsers, and the verifyctl process report a key
// held twice or text that is not JSON with a fixed message: no key name and no position from the
// input reaches it. Runs the built verifier (scripts/build-verifier.ts).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseBundle, parseManifest } from '../../../packages/verifier/dist/src/input.js';
import { parseIntegerJson } from '../../../packages/verifier/dist/src/json.js';

const MARKER = 'R6_MARKER';
const twice = `{"${MARKER}":1,"${MARKER}":2}`;
const broken = `{"${MARKER}":1,`;
const messageOf = (fn: () => unknown) => {
  try {
    fn();
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
};

for (const [name, parse] of [
  ['parseIntegerJson', parseIntegerJson],
  ['parseManifest', parseManifest],
  ['parseBundle', parseBundle],
] as const) {
  test(`${name}: a key held twice and text that is not JSON are refused by fixed messages`, () => {
    assert.equal(messageOf(() => parse(twice)), 'JSON key held twice with different values');
    assert.equal(messageOf(() => parse(broken)), 'Malformed JSON');
  });
}

test('verifyctl given a manifest holding a key twice prints the fixed message only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verifyctl-json-'));
  writeFileSync(join(dir, 'manifest.json'), twice);
  writeFileSync(join(dir, 'bundle.json'), twice);
  const bin = resolve(import.meta.dirname, '../../../packages/verifier/bin/verifyctl.js');
  const p = spawnSync(process.execPath, [bin, 'verify', '--manifest', join(dir, 'manifest.json'), '--bundle', join(dir, 'bundle.json'), '--offline'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(p.status, 2);
  assert.equal(p.stdout, '');
  assert.equal(p.stderr, 'JSON key held twice with different values\n');
});
