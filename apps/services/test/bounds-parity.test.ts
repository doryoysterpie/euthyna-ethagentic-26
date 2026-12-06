// The services' record parser (src/records/wire.ts) and the verifier's input parser
// (packages/verifier/src/input.ts) read one bounds table (packages/shared/src/bounds.ts). This test
// runs the same values through both and requires the same decision from each: for every integer
// field of every signed record in the shared order fixture, each boundary value below is written into
// that field alone, and the services' parseSigned and the verifier's parseBundle must both accept it
// or both refuse it. Runs the built verifier (scripts/build-verifier.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_SECONDS, recordTypes, UINT_MAX, type RecordName } from '@euthyna/shared';
import { parseSigned } from '../src/records/wire.ts';
import { parseBundle } from '../../../packages/verifier/dist/src/input.js';
import { types } from '../../../packages/verifier/dist/src/input.js';
import { fixture } from './order-fixture.ts';

type Field = { name: string; type: string };
const INTEGER = new Set(['uint8', 'uint64', 'uint256']);

/** The fixture's bundle in wire form: uint64 and uint256 as decimal strings, uint8 as a number. */
function wireBundle(): { domain: unknown; records: Record<string, { message: Record<string, unknown>; signature: string }>; openings: unknown; decisionRationale: unknown } {
  const b = structuredClone({ domain: fixture.domain, records: fixture.records, openings: fixture.openings, decisionRationale: fixture.decisionRationale });
  for (const [key, name] of Object.entries(types) as [string, RecordName][]) {
    const message = b.records[key].message as Record<string, unknown>;
    for (const f of recordTypes[name] as unknown as Field[]) {
      if ((f.type === 'uint64' || f.type === 'uint256') && typeof message[f.name] === 'number') message[f.name] = String(message[f.name]);
    }
  }
  return b;
}

const accepts = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};

const WIDE = [0n, 1n, MAX_SECONDS - 1n, MAX_SECONDS, MAX_SECONDS + 1n, (1n << 64n) - 1n, 1n << 64n, UINT_MAX.uint256, UINT_MAX.uint256 + 1n].map(String);
const NARROW = [0, 1, Number(UINT_MAX.uint8), Number(UINT_MAX.uint8) + 1];

test('the unchanged fixture bundle is accepted by both parsers', () => {
  const b = wireBundle();
  assert.ok(accepts(() => parseBundle(b)), 'the verifier refuses the fixture');
  for (const [key, name] of Object.entries(types) as [string, RecordName][]) assert.ok(accepts(() => parseSigned(name, b.records[key])), key);
});

test('every integer field of every record: the services and the verifier accept and refuse the same boundary values', () => {
  const differ: string[] = [];
  let compared = 0;
  for (const [key, name] of Object.entries(types) as [string, RecordName][]) {
    for (const f of recordTypes[name] as unknown as Field[]) {
      if (!INTEGER.has(f.type)) continue;
      for (const value of f.type === 'uint8' ? NARROW : WIDE) {
        const b = wireBundle();
        b.records[key]!.message[f.name] = value;
        const services = accepts(() => parseSigned(name, b.records[key]));
        const verifier = accepts(() => parseBundle(b));
        compared++;
        if (services !== verifier) differ.push(`${key}.${f.name} = ${value}: services ${services ? 'accept' : 'refuse'}, verifier ${verifier ? 'accept' : 'refuse'}`);
      }
    }
  }
  assert.ok(compared >= 100, `only ${compared} values were compared`);
  assert.deepEqual(differ, []);
});

test('completedAt = 2^63, the audited value, is refused by both', () => {
  const b = wireBundle();
  b.records.result!.message.completedAt = String(1n << 63n);
  assert.equal(accepts(() => parseSigned('VerificationResult', b.records.result)), false);
  assert.equal(accepts(() => parseBundle(b)), false);
});
