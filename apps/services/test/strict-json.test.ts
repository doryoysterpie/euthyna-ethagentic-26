// The strict JSON pass reads every member and every number as written: a member name held twice at
// any depth, however it is escaped, and a number whose text is not the text JavaScript writes for its
// value are refused, as is an integer outside -(2^53 - 1)..2^53 - 1 even where its text reads back as
// written, and text that is not one JSON value. Its message names the kind of fault only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStrictJson, StrictJsonError } from '../src/chain/strict-json.ts';

const MARKER = 'strict-json-marker';

for (const [what, text] of [
  ['an empty object', '{}'], ['an empty array', '[]'], ['a string', '"x"'], ['zero', '0'], ['a negative integer', '-1'],
  ['a fraction', '1.5'], ['a fraction with two places', '2.25'], ['true', 'true'], ['false', 'false'], ['null', 'null'],
  ['nested values with spaces', ' { "a" : [ 1 , { "b" : null } ] , "c" : "d" } '], ['one name at several depths', '{"a":{"a":1},"b":[{"a":2},{"a":3}]}'],
  ['2^53 - 1', '9007199254740991'], ['-(2^53 - 1)', '-9007199254740991'],
] as const) {
  test(`${what} passes`, () => {
    assert.doesNotThrow(() => checkStrictJson(text));
  });
}

for (const [what, text, kind] of [
  ['a member name held twice at the top', `{"a":1,"a":2,"${MARKER}":0}`, 'duplicate member'],
  ['a member name held twice in a line item', `{"line_items":[{"quantity":1200,"quantity":1300}],"${MARKER}":0}`, 'duplicate member'],
  ['a member name held twice, once written with an escape', `{"ab":1,"a\\u0062":2,"${MARKER}":0}`, 'duplicate member'],
  ['a trailing zero', `{"${MARKER}":3000.50}`, 'inexact number'],
  ['an integer beyond 2^53', `{"${MARKER}":9007199254740993}`, 'inexact number'],
  ['2^53, which reads back as written', `{"${MARKER}":9007199254740992}`, 'inexact number'],
  ['-(2^53), which reads back as written', `{"${MARKER}":-9007199254740992}`, 'inexact number'],
  ['1000000000000000100, whose double is written 1000000000000000100', `{"${MARKER}":1000000000000000100}`, 'inexact number'],
  ['an exponent', `{"${MARKER}":1e3}`, 'inexact number'],
  ['1e+23, the text JavaScript writes for its value', `{"${MARKER}":1e+23}`, 'inexact number'],
  ['-1e+23, the text JavaScript writes for its value', `{"${MARKER}":-1e+23}`, 'inexact number'],
  ['1.0e3, a fraction with an exponent', `{"${MARKER}":1.0e3}`, 'inexact number'],
  ['1E2, an exponent written with a capital', `{"${MARKER}":1E2}`, 'inexact number'],
  ['5e-324, the text JavaScript writes for its value', `{"${MARKER}":5e-324}`, 'inexact number'],
  ['a leading zero', `{"${MARKER}":0100}`, 'malformed'],
  ['a negative zero', `{"${MARKER}":-0}`, 'inexact number'],
  ['a number in an array, after an exact one', `{"${MARKER}":[1,2.0]}`, 'inexact number'],
  ['a trailing comma', `{"${MARKER}":1,}`, 'malformed'],
  ['two values', `{"${MARKER}":1} {}`, 'malformed'],
  ['a single-quoted string', `{'${MARKER}':1}`, 'malformed'],
  ['an unterminated object', `{"${MARKER}":1`, 'malformed'],
  ['a leading plus', `{"${MARKER}":+1}`, 'malformed'],
  ['a raw control character in a string', `{"${MARKER}":"a\u0001b"}`, 'malformed'],
  ['empty text', '', 'malformed'],
] as const) {
  test(`${what} is refused as ${kind}, without quoting the text`, () => {
    assert.throws(() => checkStrictJson(text), (err: unknown) => {
      assert.ok(err instanceof StrictJsonError, String(err));
      assert.equal(err.kind, kind);
      assert.ok(!err.message.includes(MARKER));
      return true;
    });
  });
}
