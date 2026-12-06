// apply-breaks refuses a selection that names an id not in the index, before anything is applied,
// with exit 1 and a fixed message: it never reports success having run no break.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'apply-breaks.ts');

for (const args of [['NO-SUCH-BREAK'], ['R6-M1a', 'NO-SUCH-BREAK']]) {
  test(`apply-breaks ${args.join(' ')}: exit 1 with a fixed message, and nothing applied`, () => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'apply-breaks: an id given is not in the index, or no break is selected\n');
  });
}
