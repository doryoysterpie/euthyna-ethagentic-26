import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

interface RequiredPart { stage: string; part: string }
interface ObservedPart { case: string; part: string; ok: boolean }
interface StageRunner {
  CASES: readonly string[];
  stages: Set<string>;
  requiredParts(id: string): RequiredPart[];
  runStages(): Promise<{ parts: ObservedPart[] }>;
}

export function checkSelectedParts(runner: Pick<StageRunner, 'CASES' | 'requiredParts'>, observed: ObservedPart[], selected = new Set(['foundry', 'services'])) {
  const pending = new Map<string, Set<string>>();
  let total = 0;
  for (const id of runner.CASES) {
    const all = runner.requiredParts(id);
    if (!all.length || all.some(p => !['foundry', 'services', 'containers'].includes(p.stage))) {
      throw new Error('unassigned acceptance case: ' + id);
    }
    const required = all.filter(p => selected.has(p.stage));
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
  for (const [id, parts] of pending) {
    if (parts.size) throw new Error('missing acceptance part: ' + id);
  }
  return { cases: pending.size, parts: total };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const containers = process.argv.length === 3 && process.argv[2] === '--containers';
  if (!containers && process.argv.length !== 2) throw new Error('use --containers or run without arguments');
  if (!existsSync(new URL('./acceptance-stages.ts', import.meta.url))) {
    if (containers) {
      const { runCheckoutContainers } = await import('./ci-checkout-containers.ts');
      runCheckoutContainers();
    } else {
      const { runCheckoutCases } = await import('./ci-checkout-cases.ts');
      await runCheckoutCases();
    }
  } else {
    const selected = new Set(containers ? ['containers'] : ['foundry', 'services']);
    process.argv.splice(2, process.argv.length - 2, '--partial', '--stages', [...selected].join(','));
    const runner: StageRunner = await import(new URL('./acceptance-stages.ts', import.meta.url).href);
    if (runner.stages.size !== selected.size || [...selected].some(stage => !runner.stages.has(stage))) {
      throw new Error('unexpected acceptance stages');
    }
    const { parts } = await runner.runStages();
    const result = checkSelectedParts(runner, parts, selected);
    console.log(`${containers ? 'Container' : 'Non-Docker'} acceptance: ${result.cases} cases, ${result.parts} parts passed`);
  }
}
