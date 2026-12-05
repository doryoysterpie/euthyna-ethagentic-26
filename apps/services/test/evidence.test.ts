import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEvidencePrivacy } from '../scripts/evidence-privacy.ts';

test('every committed artifact omits local identifiers', () => {
  checkEvidencePrivacy(fileURLToPath(new URL('../../../artifacts', import.meta.url)));
});
