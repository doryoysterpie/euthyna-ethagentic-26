// Acceptance suite: T1 to T8, T9a and T10 across Foundry, a local Anvil chain and the containers.
//
//   pnpm test:acceptance                      (from the repository root)
//   node apps/services/scripts/acceptance.ts [--partial --stages foundry,services] [--out DIR]
//
// Stages:
//   foundry     `forge test` in the contracts directory; the vault reverts of T5 and T6.
//   services    `node --test` over apps/services/test; the service cases and the Anvil cases of
//               T5, T6, T9a and T10, each found by its test name; T9a-overlap is the overlapping
//               retries in each reservation state and the repeated /verify.
//   containers  a fresh Anvil chain, a fresh deployment and the compose stack, then Orders #1 to #5
//               (T1 to T4, T8b, T8c), docker/check-isolation.sh (T8a, T8d), verifyctl on the
//               settled bundles (T1, T2, T3) and on the T7 bundles. T7b is re-signed inside the
//               provider-beta container and saved as order1-beta-resigned-tamper.json beside Order #1's
//               bundle; T7c is saved as rogue-authority/rogue-authority-bundle.json under the same
//               output directory. The deployment manifest and the isolation check output are
//               saved there too.
//   outage      runs with containers, on the same chain, before T7c: Orders #1 and #4 run again
//               through three switchable RPC endpoints with endpoints 1 and 2 down (E12-runner,
//               saved under <out>/outage/runner/), then verifyctl on the containers stage's Orders
//               #1 and #4 in the three modes of scripts/outage.ts (E12-failover, E12-unconfirmed,
//               E12-cached). Receipt caches and mode results are saved under <out>/outage/.
//
// Environment: COMPOSE_PROJECT_NAME (default a unique name; the project `euthyna` is refused),
// EUTHYNA_IMAGE (default local-services:<project>), CONTRACTS_DIR (default contracts),
// VERIFYCTL (default packages/verifier/bin/verifyctl.js). Needs forge, anvil and docker on PATH.
// Prints one line per case and a summary, writes <out>/acceptance-summary.json, and exits 1 if any
// case fails.

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../src/files.ts';
import { coverageGaps } from './coverage-gaps.ts';
import { caseStatus, completed } from './acceptance-parts.ts';
import { CASES, NOT_COVERED, outDir, requiredParts, runStages, stages, values } from './acceptance-stages.ts';

const producingCommit = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
  cwd: import.meta.dirname, encoding: 'utf8',
}).trim();
console.log('producing commit: ' + producingCommit);
mkdirSync(outDir, { recursive: true });
const { parts, serviceTotals } = await runStages();
const summary = CASES.map((c) => {
  const mine = parts.filter((p) => p.case === c);
  const observed = caseStatus(requiredParts(c), mine, stages);
  const status = observed === 'PASS' && coverageGaps.has(c) ? 'PARTLY COVERED' : observed;
  return { case: c, status, parts: mine, ...(NOT_COVERED[c] ? { notCovered: NOT_COVERED[c] } : {}) };
});
for (const s of summary) {
  console.log(`${s.status.padEnd(7)} ${s.case}`);
  for (const p of s.parts) if (!p.ok) console.log(`          FAIL ${p.part}${p.detail ? `: ${p.detail}` : ''}`);
  if (s.notCovered && s.status !== 'NOT RUN') console.log(`          not covered: ${s.notCovered}`);
}
const ran = summary.filter((s) => s.status !== 'NOT RUN');
const failed = ran.filter((s) => s.status === 'FAIL');
if (serviceTotals) console.log(`service tests: ${serviceTotals}`);
const passed = summary.filter(s => s.status === 'PASS').length;
const partlyCovered = summary.filter(s => s.status === 'PARTLY COVERED').length;
if (values.partial) console.log(`partial stages: ${[...stages].join(', ')}, ${ran.length} cases run, ${failed.length} fail`);
else console.log(`acceptance: ${ran.length} cases run, ${passed} pass, ${partlyCovered} partly covered, ${failed.length} fail, ${summary.length - ran.length} not run`);
writeFileAtomic(join(outDir, 'acceptance-summary.json'), `${JSON.stringify({ stages: [...stages], summary, serviceTotals, producingCommit }, null, 2)}\n`);
process.exit(completed(summary.filter(s => !(s.status === 'PARTLY COVERED' && coverageGaps.has(s.case))).map(s => s.status)) ? 0 : 1);
