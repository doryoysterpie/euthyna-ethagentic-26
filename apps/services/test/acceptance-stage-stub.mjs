import { mock } from 'node:test';
import * as actual from '../scripts/acceptance-stages.ts';

const runStages = async () => {
  const parts = actual.CASES.flatMap(id => actual.requiredParts(id).map(({ part }) => ({ case: id, part, ok: true })));
  if (process.env.STUB_RESULT === 'failed') parts[0].ok = false;
  if (process.env.STUB_RESULT === 'wrong-code') {
    const part = parts.find(row => row.case === 'T7c' && row.part.includes('Stage 1 FAIL'));
    if (!part) throw new Error('missing verification part');
    const report = { stage1: { status: 'FAIL', failures: [{ code: 'WRONG_DOMAIN' }] },
      stage2: { status: 'PASS', failures: [] }, stage3: { status: 'PASS', failures: [] } };
    part.ok = actual.verificationParts('T7c', 'rogue', report, [{ fail: ['UNTRUSTED_AUTHORITY'] }, 'ANY', 'ANY'])[0].ok;
  }
  const observed = process.env.STUB_RESULT === 'absent' ? parts.filter(row => row.case !== 'T1') : parts;
  return { parts: observed, serviceTotals: '' };
};
mock.module(new URL('../scripts/acceptance-stages.ts', import.meta.url), { exports: { ...actual, runStages } });
