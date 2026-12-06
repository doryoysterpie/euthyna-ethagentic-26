// Every reader of JSON text goes through one of two readers: parseStrictJson
// (apps/services/src/chain/strict-json.ts) in the services, and parseIntegerJson
// (packages/verifier/src/json.ts) in the verifier. This test reads every TypeScript, JavaScript and
// shell file that can read external input, under apps/services (src and scripts), packages/verifier
// (src, scripts and bin) and docker, and refuses a JSON.parse call, a Hono c.req.json() or a fetch
// Response .json() anywhere but those two files. Comment lines and test files are skipped.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';

const REPO = resolve(import.meta.dirname, '../../..');
const TREES = ['apps/services/src', 'apps/services/scripts', 'packages/verifier/src', 'packages/verifier/scripts', 'packages/verifier/bin', 'docker'];
const ALLOWED = new Set(['apps/services/src/chain/strict-json.ts', 'packages/verifier/src/json.ts']);
const BANNED = [/\bJSON\.parse\s*\(/, /\.req\.json\s*\(/, /\.json\s*\(\s*\)/];
const SOURCE = /\.(?:ts|mts|cts|js|mjs|cjs|sh)$/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : files(join(dir, e.name))) : SOURCE.test(e.name) ? [join(dir, e.name)] : [],
  );
}

/** The repository-relative path and line of every banned reader in `paths`. */
function hitsIn(paths: string[]): string[] {
  const hits: string[] = [];
  for (const path of paths) {
    const rel = relative(REPO, path);
    if (ALLOWED.has(rel) || /\.test\.[a-z]+$/.test(rel)) continue;
    readFileSync(path, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const code = line.trim();
        if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*') || code.startsWith('#')) return;
        if (BANNED.some((re) => re.test(code))) hits.push(`${rel}:${i + 1}`);
      });
  }
  return hits;
}

const all = TREES.flatMap((t) => {
  const dir = join(REPO, t);
  assert.ok(existsSync(dir), `${t} is missing`);
  return files(dir);
});

test('the scan reaches every tree it names, the docker shell scripts and the verifier scripts included', () => {
  const rels = all.map((p) => relative(REPO, p));
  for (const t of TREES) assert.ok(rels.some((r) => r.startsWith(`${t}/`)), `no file scanned under ${t}`);
  for (const f of ['docker/check-isolation.sh', 'packages/verifier/scripts/sepolia-check.mjs', 'packages/verifier/src/input.ts', 'apps/services/scripts/run-order.ts']) {
    assert.ok(rels.includes(f), `${f} is not scanned`);
  }
  assert.ok(all.length > 40, 'the scan found too few files');
});

test('no JSON reader but parseStrictJson or parseIntegerJson in the services, the verifier or docker', () => {
  assert.deepEqual(hitsIn(all), []);
});
