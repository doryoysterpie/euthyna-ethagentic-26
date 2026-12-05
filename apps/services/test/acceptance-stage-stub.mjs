import { mock } from 'node:test';
import * as actual from '../scripts/acceptance-stages.ts';

const runStages = async () => {
  const parts = actual.CASES.flatMap(id => actual.requiredParts(id).map(({ part }) => ({ case: id, part, ok: true })));
  if (process.env.STUB_RESULT === 'mixed') {
    parts[0] = { ...parts[0], ok: false, detail: 'fixture failure' };
    parts[1] = { ...parts[1], ok: false };
    return { parts: parts.filter(row => row.case !== 'T3'), serviceTotals: 'tests 5, pass 4, fail 1' };
  }
  if (process.env.STUB_RESULT === 'failed') parts[0].ok = false;
  const observed = process.env.STUB_RESULT === 'absent' ? parts.filter(row => row.case !== 'T1') : parts;
  return { parts: observed, serviceTotals: '' };
};
mock.module(new URL('../scripts/acceptance-stages.ts', import.meta.url), { exports: { ...actual, runStages } });
