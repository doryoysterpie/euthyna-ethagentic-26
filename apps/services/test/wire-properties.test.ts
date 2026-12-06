// Property tests for the record wire parser: every record type, generated messages, unknown and
// missing keys, integer bounds and hex lengths.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { recordTypes, type RecordName } from '@euthyna/shared';
import { getAddress } from 'viem';
import { MAX_SECONDS } from '../src/clock.ts';
import { messageToWire, parseMessage, parseSigned, WireError } from '../src/records/wire.ts';

type Field = { readonly name: string; readonly type: string };
const NAMES = Object.keys(recordTypes) as RecordName[];
const fieldsOf = (name: RecordName) => recordTypes[name] as unknown as readonly Field[];
// Every uint64 field is a time, bounded at MAX_SECONDS.
const MAX = { uint64: MAX_SECONDS, uint256: (1n << 256n) - 1n } as const;
const RUNS = { numRuns: 300 };

/** Hex of `bytes` bytes with each letter in random case. */
const hex = (bytes: number) =>
  fc.tuple(fc.uint8Array({ minLength: bytes, maxLength: bytes }), fc.array(fc.boolean(), { minLength: bytes * 2, maxLength: bytes * 2 })).map(
    ([b, upper]) => `0x${[...Buffer.from(b).toString('hex')].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join('')}`,
  );

/** A valid address as the strict reader accepts it: nonzero, written all lower case, all upper case or with its EIP-55 checksum. */
const address = fc
  .tuple(fc.uint8Array({ minLength: 20, maxLength: 20 }).filter((b) => b.some((x) => x !== 0)), fc.constantFrom('lower', 'upper', 'checksum'))
  .map(([b, form]) => {
    const digits = Buffer.from(b).toString('hex');
    return form === 'lower' ? `0x${digits}` : form === 'upper' ? `0x${digits.toUpperCase()}` : getAddress(`0x${digits}`);
  });

const valueOf = (type: string): fc.Arbitrary<unknown> => {
  switch (type) {
    case 'address': return address;
    case 'bytes32': return hex(32);
    case 'uint64': return fc.bigInt({ min: 0n, max: MAX.uint64 }).map(String);
    case 'uint256': return fc.bigInt({ min: 0n, max: MAX.uint256 }).map(String);
    case 'uint8': return fc.integer({ min: 0, max: 255 });
    case 'bool': return fc.boolean();
    default: throw new Error(`no generator for ${type}`);
  }
};

const messageOf = (name: RecordName) =>
  fc.record(Object.fromEntries(fieldsOf(name).map((f) => [f.name, valueOf(f.type)])) as Record<string, fc.Arbitrary<unknown>>);

/** A record name with a valid wire message for it. */
const anyRecord = fc.constantFrom(...NAMES).chain((name) => messageOf(name).map((message) => ({ name, message })));

/** A record name, a valid message and one of its fields of the given types. */
const withField = (types: readonly string[]) =>
  fc.constantFrom(...NAMES.filter((n) => fieldsOf(n).some((f) => types.includes(f.type)))).chain((name) =>
    fc.tuple(messageOf(name), fc.constantFrom(...fieldsOf(name).filter((f) => types.includes(f.type)))).map(([message, field]) => ({ name, message, field })),
  );

const refuses = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(fn, (err: unknown) => err instanceof WireError && pattern.test(err.message));

test('every generated valid message parses, and its wire form is the input with addresses checksummed and bytes32 lowered', () => {
  fc.assert(fc.property(anyRecord, ({ name, message }) => {
    const wire = messageToWire(name, parseMessage(name, message));
    const expected = Object.fromEntries(fieldsOf(name).map((f) => {
      const v = message[f.name];
      if (f.type === 'address') return [f.name, getAddress(v as string)];
      if (f.type === 'bytes32') return [f.name, (v as string).toLowerCase()];
      return [f.name, v];
    }));
    assert.deepEqual(wire, expected);
  }), RUNS);
});

test('any key outside the record type is refused, including __proto__ and constructor', () => {
  const key = fc.oneof(fc.string({ minLength: 1 }), fc.constantFrom('__proto__', 'constructor', 'toString', 'signature', 'message'));
  fc.assert(fc.property(anyRecord, key, fc.jsonValue(), ({ name, message }, k, v) => {
    fc.pre(!fieldsOf(name).some((f) => f.name === k));
    const raw = { ...message };
    Object.defineProperty(raw, k, { value: v, enumerable: true, configurable: true, writable: true });
    assert.throws(() => parseMessage(name, raw), (err: unknown) => err instanceof WireError && err.message === `${name}: unknown field`);
  }), RUNS);
});

test('any missing field is refused', () => {
  fc.assert(fc.property(anyRecord.chain(({ name, message }) => fc.constantFrom(...fieldsOf(name)).map((f) => ({ name, message, f }))), ({ name, message, f }) => {
    const raw = { ...message };
    delete raw[f.name];
    refuses(() => parseMessage(name, raw), /missing/);
  }), RUNS);
});

test('uint64 and uint256 accept 0 and the maximum, and refuse the maximum plus anything, negatives, leading zeros and non-strings', () => {
  fc.assert(fc.property(withField(['uint64', 'uint256']), fc.bigInt({ min: 1n, max: 1n << 300n }), ({ name, message, field }, over) => {
    const max = MAX[field.type as keyof typeof MAX];
    const at = (v: unknown) => parseMessage(name, { ...message, [field.name]: v });
    assert.equal((at(max.toString()) as Record<string, unknown>)[field.name], max);
    assert.equal((at('0') as Record<string, unknown>)[field.name], 0n);
    refuses(() => at((max + over).toString()), /out of range/);
    refuses(() => at(`-${over}`), /not a decimal string/);
    refuses(() => at(`0${over}`), /not a decimal string/);
    refuses(() => at(Number(over % 1000n)), /not a decimal string/);
    refuses(() => at(over), /not a decimal string/);
  }), RUNS);
});

test('uint8 accepts 0 to 255 and refuses anything above, below, fractional or not a number', () => {
  fc.assert(fc.property(withField(['uint8']), fc.integer({ min: 256, max: 2 ** 31 }), fc.double({ noInteger: true }), ({ name, message, field }, over, frac) => {
    const at = (v: unknown) => parseMessage(name, { ...message, [field.name]: v });
    assert.equal((at(255) as Record<string, unknown>)[field.name], 255);
    assert.equal((at(0) as Record<string, unknown>)[field.name], 0);
    refuses(() => at(over), /not a uint8/);
    refuses(() => at(-over), /not a uint8/);
    refuses(() => at(frac), /not a uint8/);
    refuses(() => at(String(over % 256)), /not a uint8/);
  }), RUNS);
});

test('bytes32 refuses any length other than 64 hex digits, any non-hex digit and a missing 0x', () => {
  const badLength = fc.integer({ min: 0, max: 80 }).filter((n) => n !== 32).chain((n) => hex(n));
  fc.assert(fc.property(withField(['bytes32']), badLength, hex(32), fc.integer({ min: 2, max: 65 }), fc.constantFrom('g', 'z', ' ', 'x', '-'), ({ name, message, field }, short, good, at, ch) => {
    const set = (v: unknown) => parseMessage(name, { ...message, [field.name]: v });
    refuses(() => set(short), /not bytes32/);
    refuses(() => set(good.slice(0, at) + ch + good.slice(at + 1)), /not bytes32/);
    refuses(() => set(good.slice(2)), /not bytes32/);
    refuses(() => set(`${good}0`), /not bytes32/);
  }), RUNS);
});

test('address refuses any length other than 40 hex digits', () => {
  const badLength = fc.integer({ min: 0, max: 40 }).filter((n) => n !== 20).chain((n) => hex(n));
  fc.assert(fc.property(withField(['address']), badLength, ({ name, message, field }, bad) => {
    refuses(() => parseMessage(name, { ...message, [field.name]: bad }), /not an address/);
  }), RUNS);
});

// The strict reader refuses a mixed-case address whose case is not its EIP-55 checksum, and zero.
test('address refuses a mixed case that is not the checksum, and zero', () => {
  const badCase = fc
    .tuple(fc.uint8Array({ minLength: 20, maxLength: 20 }), fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }))
    .map(([b, upper]) => `0x${[...Buffer.from(b).toString('hex')].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join('')}`)
    .filter((v) => /[a-f]/.test(v.slice(2)) && /[A-F]/.test(v) && v !== getAddress(v));
  fc.assert(fc.property(withField(['address']), badCase, ({ name, message, field }, bad) => {
    refuses(() => parseMessage(name, { ...message, [field.name]: bad }), /not an address/);
    refuses(() => parseMessage(name, { ...message, [field.name]: `0x${'0'.repeat(40)}` }), /not an address/);
  }), RUNS);
});

test('a signature of any length other than 65 bytes is refused', () => {
  const badLength = fc.integer({ min: 0, max: 100 }).filter((n) => n !== 65).chain((n) => hex(n));
  fc.assert(fc.property(anyRecord, badLength, ({ name, message }, signature) => {
    refuses(() => parseSigned(name, { message, signature }), /signature must be 65 bytes/);
  }), RUNS);
});
