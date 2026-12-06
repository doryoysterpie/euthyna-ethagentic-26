// Every reader of JSON text in the services and their scripts goes through parseStrictJson
// (src/chain/strict-json.ts): request bodies, standard input, files and stored rows. This test reads
// every TypeScript file under src and scripts and refuses a JSON.parse call, a Hono c.req.json() or
// a fetch Response .json() anywhere but strict-json.ts itself. Comment lines and the test files kept
// under scripts are skipped.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const ALLOWED = 'src/chain/strict-json.ts';
const BANNED = [/\bJSON\.parse\s*\(/, /\.req\.json\s*\(/, /\.json\s*\(\s*\)/];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
}

test('no JSON reader but parseStrictJson in src or scripts', () => {
  const hits: string[] = [];
  const all = [...files(join(ROOT, 'src')), ...files(join(ROOT, 'scripts'))];
  assert.ok(all.length > 20, 'the scan found too few files');
  for (const path of all) {
    const rel = relative(ROOT, path);
    if (rel === ALLOWED || rel.endsWith('.test.ts')) continue;
    readFileSync(path, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const code = line.trim();
        if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
        if (BANNED.some((re) => re.test(code))) hits.push(`${rel}:${i + 1}`);
      });
  }
  assert.deepEqual(hits, []);
});
