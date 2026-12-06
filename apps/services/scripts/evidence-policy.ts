import { coverageGaps } from './coverage-gaps.ts';
import { CASES, requiredParts } from './acceptance-plan.ts';

export const optionalEvidence = [
  { file: 'deployment-manifest.sepolia.json', reason: 'filled by the Sepolia run' },
  ...['order2-forbidden-field-refusal.json', 'order3-no-eligible-provider.json', 't10a-order-reserved-refusal.json']
    .map(file => ({ file, reason: 'no signed record type for refusals or halts exists yet' })),
  { file: 'surface-inspection.md', reason: 'written from the Sepolia run: it needs explorer links' },
];

export const settledNames = [
  ['order1', 'order1-beta-match-settled'], ['order2', 'order2-recovered-settled'],
  ['order4', 'order4-alpha-match-settled'], ['order5', 'order5-mismatch-settled'],
] as const;

export const requiredEvidence = [
  'acceptance-summary.json', 'check-isolation.txt', 'deployment-manifest.anvil.json', 'digest-agreement.json',
  'forge-test-vv.txt', 'pnpm-test-acceptance.txt', 'order1-beta-resigned-tamper.json',
  'rogue-authority-bundle.json', 'rogue-authority-settlement.json',
  ...settledNames.flatMap(([, name]) => ['.json', '.settlement.json', '.calldata.json'].map(ext => name + ext)),
  ...settledNames.filter(([order]) => order === 'order1' || order === 'order4')
    .flatMap(([order, name]) => [name + '.receipt-cache.json', order + '-outage-modes.json']),
];

interface CaseResult { case: string; status: string; notCovered?: string; parts: { case: string; part: string; ok: boolean }[] }

export function checkSummary(rows: CaseResult[]) {
  if (!Array.isArray(rows) || rows.length !== CASES.length) throw Error('incomplete acceptance case list');
  for (const id of CASES) {
    const row = rows.find(r => r.case === id);
    const gap = coverageGaps.get(id);
    if (!row || row.status !== (gap ? 'PARTLY COVERED' : 'PASS') || (gap && row.notCovered !== gap)) throw Error('acceptance case did not pass: ' + id);
    const names = new Set(requiredParts(id).map(p => p.part));
    if (!Array.isArray(row.parts) || row.parts.length !== names.size ||
        !row.parts.every(p => p.case === id && p.ok === true && names.delete(p.part))) {
      throw Error('acceptance part mismatch: ' + id);
    }
  }
}

export function checkLog(log: string) {
  const lines = log.trimEnd().split(/\r?\n/);
  const count = CASES.length;
  const cases = lines.filter(line => /^(?:PASS|FAIL|PARTLY COVERED|PARTIAL|NOT RUN)\s+/.test(line));
  const services = /^service tests: tests ([1-9]\d*), pass \1, fail 0$/.test(lines.at(-2) ?? '');
  const reports = CASES.every((id, i) => {
    const gap = coverageGaps.get(id);
    if (!gap) return cases[i] === 'PASS    ' + id;
    const heading = 'PARTLY COVERED ' + id;
    return cases[i] === heading && lines[lines.indexOf(heading) + 1] === '          not covered: ' + gap;
  });
  const partial = coverageGaps.size;
  if (cases.length !== count || !reports || !services ||
      lines.at(-1) !== `acceptance: ${count} cases run, ${count - partial} pass, ${partial} partly covered, 0 fail, 0 not run`) {
    throw Error('incomplete acceptance transcript');
  }
}
