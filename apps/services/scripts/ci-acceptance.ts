import { pathToFileURL } from 'node:url';

interface RequiredPart { stage: string; part: string }
interface ObservedPart { case: string; part: string; ok: boolean }
interface StageRunner {
  CASES: readonly string[];
  stages: Set<string>;
  requiredParts(id: string): RequiredPart[];
  runStages(): Promise<{ parts: ObservedPart[] }>;
}

export function checkSelectedParts(runner: Pick<StageRunner, 'CASES' | 'requiredParts'>, observed: ObservedPart[]) {
  const pending = new Map<string, Set<string>>();
  let total = 0;
  for (const id of runner.CASES) {
    const required = runner.requiredParts(id).filter(p => p.stage === 'foundry' || p.stage === 'services');
    if (!required.length) continue;
    const parts = new Set(required.map(p => p.part));
    if (parts.size !== required.length || pending.has(id)) throw new Error('duplicate planned acceptance part');
    pending.set(id, parts);
    total += parts.size;
  }
  if (!total) throw new Error('empty acceptance plan');
  for (const part of observed) {
    if (!pending.get(part.case)?.delete(part.part)) throw new Error('unexpected acceptance part');
    if (part.ok !== true) throw new Error('acceptance part failed: ' + part.case + ' ' + part.part);
  }
  if (observed.length !== total) throw new Error('missing acceptance part');
  return { cases: pending.size, parts: total };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) throw new Error('run without arguments');
  process.argv.push('--partial', '--stages', 'foundry,services');
  const runner: StageRunner = await import(new URL('./acceptance-stages.ts', import.meta.url).href);
  if (runner.stages.size !== 2 || !runner.stages.has('services') || !runner.stages.has('foundry')) {
    throw new Error('expected foundry and services stages');
  }
  const { parts } = await runner.runStages();
  const result = checkSelectedParts(runner, parts);
  console.log(`Non-Docker acceptance: ${result.cases} cases, ${result.parts} parts passed`);
}
