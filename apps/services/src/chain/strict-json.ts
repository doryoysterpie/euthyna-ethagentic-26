// A strict pass over JSON text, run before JSON.parse, which keeps only the last of two members with
// one name and reads a number's text as the nearest double. The pass reads every member and every
// number as written: it refuses an object holding a member name twice, at any depth, and a number
// whose text is not the text JavaScript writes for the value it reads as (a trailing zero,
// an exponent), or an integer whose exact value, read from its digits, lies outside
// -(2^53 - 1)..2^53 - 1. Its errors name the kind of fault, never the text.

export class StrictJsonError extends Error {
  readonly kind: 'malformed' | 'duplicate member' | 'inexact number';
  constructor(kind: StrictJsonError['kind']) {
    super(`the JSON text holds ${kind === 'malformed' ? 'a syntax error' : kind === 'inexact number' ? 'an inexact number' : 'a duplicate member'}`);
    this.kind = kind;
  }
}

const WS = new Set([' ', '\t', '\n', '\r']);
const INTEGER = /^-?[0-9]+$/;
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

/** Throws StrictJsonError unless `text` is one JSON value with no member name held twice and every number exact. */
export function checkStrictJson(text: string): void {
  let i = 0;
  const fail = (kind: StrictJsonError['kind'] = 'malformed'): never => {
    throw new StrictJsonError(kind);
  };
  const space = () => {
    while (i < text.length && WS.has(text[i]!)) i++;
  };
  const token = (re: RegExp): string => {
    re.lastIndex = i;
    const m = re.exec(text);
    if (m === null) fail();
    i += m![0].length;
    return m![0];
  };
  const literal = (word: string) => {
    if (text.startsWith(word, i)) i += word.length;
    else fail();
  };
  const value = (depth: number): void => {
    if (depth > 512) fail();
    space();
    const c = text[i];
    if (c === '{') {
      i++;
      const seen = new Set<string>();
      space();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        space();
        const name = JSON.parse(token(STRING)) as string;
        if (seen.has(name)) fail('duplicate member');
        seen.add(name);
        space();
        if (text[i] !== ':') fail();
        i++;
        value(depth + 1);
        space();
        if (text[i] === ',') i++;
        else if (text[i] === '}') {
          i++;
          return;
        } else fail();
      }
    }
    if (c === '[') {
      i++;
      space();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value(depth + 1);
        space();
        if (text[i] === ',') i++;
        else if (text[i] === ']') {
          i++;
          return;
        } else fail();
      }
    }
    if (c === '"') {
      token(STRING);
      return;
    }
    if (c === 't') return literal('true');
    if (c === 'f') return literal('false');
    if (c === 'n') return literal('null');
    const n = token(NUMBER);
    if (JSON.stringify(Number(n)) !== n) fail('inexact number');
    if (INTEGER.test(n) && (BigInt(n) > SAFE || BigInt(n) < -SAFE)) fail('inexact number');
  };
  value(0);
  space();
  if (i !== text.length) fail();
}
