import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEvidencePrivacy } from '../scripts/evidence-privacy.ts';

test('every committed artifact omits local identifiers', () => {
  checkEvidencePrivacy(fileURLToPath(new URL('../../../artifacts', import.meta.url)));
});

for (const kind of ['file', 'folder'] as const) {
  test('frozen evidence refuses a local identifier in a ' + kind + ' name', t => {
    const root = mkdtempSync(join(tmpdir(), 'evidence-name-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const entry = join(root, 'operator' + '@' + 'example.org');
    if (kind === 'file') writeFileSync(entry, 'public');
    else mkdirSync(entry);
    assert.throws(() => checkEvidencePrivacy(root), { message: 'frozen evidence contains a local identifier' });
  });
}

test('evidence admits verifier failure subjects and refuses encoded locations and local hosts', t => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-subject-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'result.txt');
  writeFileSync(entry, 'FEE_MISMATCH@acceptance.agreedFee LINK_MISMATCH@receipt.acceptanceHash');
  checkEvidencePrivacy(root);
  for (const text of ['%2F' + ['Users', 'operator'].join('%2F'), ['machine', 'local'].join('.')]) {
    writeFileSync(entry, text);
    assert.throws(() => checkEvidencePrivacy(root), { message: 'frozen evidence contains a local identifier' });
  }
});
