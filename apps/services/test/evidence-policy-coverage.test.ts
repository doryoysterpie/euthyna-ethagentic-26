import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, requiredParts } from '../scripts/acceptance-plan.ts';
import { checkSummary } from '../scripts/evidence-policy.ts';

const gap = 'no signed ReleaseRefusal record: the refusal is a 403 response';
for (const fault of ['other explanation', 'another partial case', 'failed implemented part', 'T3 reported as PASS']) {
  test('the freezer refuses ' + fault, () => {
    const rows = CASES.map(id => ({ case: id, status: id === 'T3' ? 'PARTLY COVERED' : 'PASS',
      ...(id === 'T3' ? { notCovered: gap } : {}), parts: requiredParts(id).map(p => ({ case: id, part: p.part, ok: true })) }));
    checkSummary(rows);
    const t3 = rows.find(r => r.case === 'T3')!;
    if (fault === 'other explanation') t3.notCovered = 'other reason';
    if (fault === 'another partial case') rows.find(r => r.case === 'T4')!.status = 'PARTLY COVERED';
    if (fault === 'failed implemented part') t3.parts[0]!.ok = false;
    if (fault === 'T3 reported as PASS') t3.status = 'PASS';
    assert.throws(() => checkSummary(rows), /acceptance (case did not pass|part mismatch)/, fault + ' accepted');
  });
}
