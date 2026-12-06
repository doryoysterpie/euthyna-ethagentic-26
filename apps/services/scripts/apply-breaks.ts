// Applies each break in artifacts/evidence/breaks/index.json to this checkout with plain `git apply`,
// runs its command, records the result and reverses the patch with `git apply -R`. A break is caught
// when its command exits nonzero with at least one failing test.
//
//   node apps/services/scripts/apply-breaks.ts [id ...]
//
// It refuses to start unless tracked files are unchanged and the code is the code at the head the
// index names (only artifacts/evidence/breaks and this script may differ). Commands run from the index's `cwd`, with
// the PATH of the caller: node, and anvil for the deployment tests. A patch that touches
// packages/shared is followed, after it is applied and after it is reversed, by a rebuild of the
// shared package (npx tsc -p tsconfig.json there), which the services import from its dist; a patch
// that touches packages/shared or packages/verifier is followed by a rebuild of the verifier, which
// copies the shared sources first (node scripts/prepare-shared.mjs, then npx tsc -p tsconfig.json). Each line printed is: id, exit status, tests, failures,
// the result, and the command, quoted for a POSIX shell. A break's result is CAUGHT or NOT CAUGHT.
//
// An entry with "control": true is a control: its patch is harmless, so its tests must still pass, and
// its "reason" says in one line why it is harmless. Its result is CONTROL PASSED when the command exits
// 0 with at least one test selected and no failure, CONTROL OVER-SENSITIVE when a test fails under the harmless
// patch, and CONTROL NOT PASSED otherwise. The last lines give the number of breaks run and caught, the
// number of controls run and passed, and each control by name with its reason.
//
// The exit status is 0 only when every entry applied and reversed, every break was caught and every
// control passed. An id not in the index, a selection of no break, or a control anywhere in the index
// without its reason exits 1 before anything is applied.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseStrictJson } from '../src/chain/strict-json.ts';

const root = resolve(import.meta.dirname, '..', '..', '..');
const dir = join(root, 'artifacts', 'evidence', 'breaks');
const index = parseStrictJson(readFileSync(join(dir, 'index.json'), 'utf8')) as {
  head: string;
  cwd: string;
  breaks: { id: string; label: string; patch: string; files: string[]; cmd: string[]; control?: unknown; reason?: unknown }[];
};

const wanted = new Set(process.argv.slice(2));
const known = new Set(index.breaks.map((b) => b.id));
const selected = index.breaks.filter((b) => wanted.size === 0 || wanted.has(b.id));
if ([...wanted].some((id) => !known.has(id)) || selected.length === 0) {
  console.error('apply-breaks: an id given is not in the index, or no break is selected');
  process.exit(1);
}

const isControl = (b: { control?: unknown }) => b.control !== undefined;
for (const b of index.breaks.filter(isControl)) {
  if (b.control !== true || typeof b.reason !== 'string' || b.reason.trim() === '' || /[\r\n]/.test(b.reason)) {
    console.error(`apply-breaks: ${b.id} is marked as a control without "control": true and a one-line reason`);
    process.exit(1);
  }
}

const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
const quote = (a: string) => (/^[A-Za-z0-9_\/.=:,+-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`);

if (git('status', '--porcelain', '--untracked-files=no').stdout !== '') {
  console.error('apply-breaks: tracked files have changes; run it on a clean checkout');
  process.exit(2);
}
if (git('diff', '--quiet', index.head, 'HEAD', '--', '.', ':(exclude)artifacts/evidence/breaks', ':(exclude)apps/services/scripts/apply-breaks.ts').status !== 0) {
  console.error(`apply-breaks: the code in this checkout is not the code at ${index.head}`);
  process.exit(2);
}

const run = (cmd: string, args: string[], cwd: string, what: string) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`the ${what} rebuild failed`);
};
const rebuild = (shared: boolean) => {
  if (shared) run('npx', ['tsc', '-p', 'tsconfig.json'], join(root, 'packages', 'shared'), 'shared');
  run('node', ['scripts/prepare-shared.mjs'], join(root, 'packages', 'verifier'), 'verifier');
  run('npx', ['tsc', '-p', 'tsconfig.json'], join(root, 'packages', 'verifier'), 'verifier');
};

let ok = true;
let caughtBreaks = 0;
let passedControls = 0;
console.log(`head ${index.head}`);
for (const b of selected) {
  const patch = join(dir, b.patch);
  const shown = b.cmd.map(quote).join(' ');
  if (git('apply', patch).status !== 0) {
    console.log(`${b.id}\tNOT APPLIED\t${shown}`);
    ok = false;
    continue;
  }
  const shared = b.files.some((f) => f.startsWith('packages/shared/'));
  const verifier = shared || b.files.some((f) => f.startsWith('packages/verifier/'));
  let line: string;
  try {
    if (verifier) rebuild(shared);
    const r = spawnSync(b.cmd[0]!, b.cmd.slice(1), { cwd: join(root, index.cwd), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const out = `${r.stdout}${r.stderr}`;
    const node = { tests: /^ℹ tests (\d+)$/m.exec(out)?.[1], fail: /^ℹ fail (\d+)$/m.exec(out)?.[1] };
    const vitest = /Tests\s+(?:(\d+) failed \| )?\d+ passed \((\d+)\)|Tests\s+(\d+) failed \((\d+)\)/.exec(out);
    const tests = node.tests ?? vitest?.[2] ?? vitest?.[4] ?? '?';
    const fail = node.fail ?? vitest?.[1] ?? vitest?.[3] ?? (vitest ? '0' : '?');
    const caught = r.status !== 0 && Number(fail) > 0;
    // When a name pattern selects no test in a file, node reports the file itself as one passing test.
    const selectsNone = b.cmd.some((a) => out.split('\n').some((l) => l.startsWith(`✔ ${a} (`)));
    const passed = r.status === 0 && Number(tests) > 0 && Number(fail) === 0 && !selectsNone;
    let result: string;
    if (isControl(b)) {
      result = passed ? 'CONTROL PASSED' : caught ? 'CONTROL OVER-SENSITIVE' : 'CONTROL NOT PASSED';
      if (passed) passedControls += 1;
      else ok = false;
    } else {
      result = caught ? 'CAUGHT' : 'NOT CAUGHT';
      if (caught) caughtBreaks += 1;
      else ok = false;
    }
    line = `${b.id}\texit ${r.status}\ttests ${tests}\tfail ${fail}\t${result}\t${shown}`;
  } finally {
    if (git('apply', '-R', patch).status !== 0) {
      console.error(`apply-breaks: ${b.id} could not be reversed`);
      process.exit(2);
    }
    if (verifier) rebuild(shared);
  }
  console.log(line);
}
if (git('status', '--porcelain', '--untracked-files=no').stdout !== '') {
  console.error('apply-breaks: tracked files differ after the last reversal');
  process.exit(2);
}
const controls = selected.filter(isControl);
console.log(`breaks: ${selected.length - controls.length} run, ${caughtBreaks} caught`);
console.log(`controls: ${controls.length} run, ${passedControls} passed`);
for (const c of controls) console.log(`control ${c.id}: ${String(c.reason)}`);
process.exit(ok ? 0 : 1);
