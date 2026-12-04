import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeFileAtomic } from '../src/files.ts';

for (const limit of [1, 0]) {
  test(`writeFileAtomic with ${limit}-byte writes preserves the complete file`, (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'atomic-progress-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, 'policy');
    fs.writeFileSync(target, 'previous');
    const text = 'updated π policy\n';
    const original = fs.writeSync;
    let calls = 0;
    const mock = t.mock.method(fs, 'writeSync', (fd: number, buffer: Buffer, offset: number, length: number) => {
      calls++;
      if (limit === 0 && calls > 1) throw new Error('retried a zero-byte write');
      return original(fd, buffer, offset, Math.min(limit, length));
    });
    syncBuiltinESMExports();
    try {
      if (limit === 1) writeFileAtomic(target, text);
      else {
        let failure: unknown;
        try {
          writeFileAtomic(target, text);
        } catch (error) {
          failure = error;
        }
        assert.ok(failure instanceof Error && failure.message === 'write made no progress', 'expected the fixed zero-write error');
      }
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(fs.readFileSync(target, 'utf8') === (limit === 1 ? text : 'previous'), 'destination must contain the complete expected text');
    assert.deepEqual(fs.readdirSync(dir), ['policy']);
    assert.equal(calls, limit === 1 ? Buffer.byteLength(text) : 1);
  });
}
