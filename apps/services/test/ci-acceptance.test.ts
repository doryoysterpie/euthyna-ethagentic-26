import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseShell, walk, type Node as ShellNode } from 'sh-syntax/sync';
import { parse } from 'yaml';
import { checkoutCaseResult } from '../scripts/ci-checkout-cases.ts';
import { countTests } from '../scripts/ci-test-command.ts';
import { checkSelectedParts } from '../scripts/ci-acceptance.ts';

const plan = { CASES: ['one', 'two'], requiredParts(id: string) {
  return id === 'one' ? [{ stage: 'foundry', part: 'a' }, { stage: 'containers', part: 'b' }]
    : [{ stage: 'services', part: 'c' }];
} };
const first = { case: 'one', part: 'a', ok: true };
const second = { case: 'two', part: 'c', ok: true };

test('selected acceptance stages require every planned part exactly once', () => {
  assert.deepEqual(checkSelectedParts(plan, [second, first]), { cases: 2, parts: 2 });
  assert.throws(() => checkSelectedParts(plan, [first]), /missing acceptance part/);
  assert.throws(() => checkSelectedParts(plan, []), /missing acceptance part/);
  assert.throws(() => checkSelectedParts(plan, [first, first]), /unexpected acceptance part/);
  assert.throws(() => checkSelectedParts(plan, [first, { ...second, ok: false }]), /acceptance part failed/);
  assert.throws(() => checkSelectedParts({ CASES: [], requiredParts: () => [] }, []), /empty acceptance plan/);
});

test('CI counts require a nonempty passing suite and a clean key scan', async () => {
  const passing = ['# tests 2', '# pass 2', '# fail 0'];
  assert.equal(await countTests(passing, false), 2);
  assert.equal(await countTests([...passing, 'key tests: exit 0; runs of 64 hexadecimal digits in the test output: 0'], true), 2);
  await assert.rejects(countTests([], false), /missing or failed tests/);
  await assert.rejects(countTests(['ℹ tests 1', 'ℹ pass 0', 'ℹ fail 1'], false), /missing or failed tests/);
  await assert.rejects(countTests(passing, true), /missing clean key test summary/);
});

test('a failed process with passing counts stays failed and its raw output is omitted', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "# tests 2" "# pass 2" "# fail 0" "raw-output-marker"\nexit 7\n', { mode: 0o700 });
  const command = fileURLToPath(new URL('../scripts/ci-test-command.ts', import.meta.url));
  const run = spawnSync(process.execPath, [command, 'services'], { env: { PATH: dir }, encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 1, 'failed command accepted');
  assert.match(run.stderr, /test command failed/);
  assert.ok(!(run.stdout + run.stderr).includes('raw-output-marker'), 'raw command output printed');
});

test('the pull request job runs full acceptance with its own keys, project and cleanup', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/services.yml', import.meta.url), 'utf8');
  const keys = workflow.indexOf('keys:generate');
  const run = workflow.indexOf('ci-acceptance.ts --containers');
  const other = workflow.indexOf('node apps/services/scripts/ci-acceptance.ts;');
  const cleanup = workflow.indexOf('docker compose down -v --remove-orphans');
  assert.doesNotMatch(workflow.slice(workflow.indexOf('id: keys'), keys), /hashFiles/, 'container checks skipped on this checkout');
  assert.ok(other >= 0 && other < keys && keys < run && run < cleanup, 'complete Docker acceptance steps missing');
  assert.match(workflow, /COMPOSE_PROJECT_NAME: .*github\.run_id.*github\.run_attempt/, 'project must be unique to the run');
  assert.match(workflow.slice(run), /if:.*always\(\)/, 'cleanup must run after failure');
});

test('the container stage requires every container case and passing part', () => {
  const selected = new Set(['containers']);
  const observed = { case: 'one', part: 'b', ok: true };
  assert.deepEqual(checkSelectedParts(plan, [observed], selected), { cases: 1, parts: 1 });
  assert.throws(() => checkSelectedParts(plan, [], selected), /missing acceptance part: one/);
  assert.throws(() => checkSelectedParts(plan, [{ ...observed, ok: false }], selected), /acceptance part failed/);
  for (const stage of ['', 'unscheduled']) {
    const unassigned = { CASES: ['lost'], requiredParts: () => stage ? [{ stage, part: 'a' }] : [] };
    assert.throws(() => checkSelectedParts(unassigned, [], selected), /unassigned acceptance case: lost/);
  }
});

test('zero executed tests cannot satisfy a successful command', async () => {
  await assert.rejects(countTests(['# tests 0', '# pass 0', '# fail 0'], false),
    { message: 'missing or failed tests: tests 0, pass 0, fail 0' }, 'zero tests accepted');
});

function shellWord(node: ShellNode): string {
  switch (node.type) {
    case 'Lit':
    case 'SglQuoted': return node.value;
    case 'DblQuoted':
    case 'Word': return node.parts.map(shellWord).join('');
    default: return '$';
  }
}

function checkCheckoutWorkflow(source: string) {
  type Step = { run?: string; uses?: string; with?: { ref?: unknown } };
  const workflow: { jobs: Record<string, { steps?: Step[] }> } = parse(source);
  const commands = new Set(['node', 'pnpm', 'forge', 'docker', 'printf', 'echo', 'exit', 'test', 'rm']);
  const safeGit = new Set(['status --short', 'rev-parse HEAD']);
  const refuse = () => { throw new Error('another revision entered the checkout'); };
  for (const job of Object.values(workflow.jobs)) {
    let checkedOut = false;
    for (const step of job.steps ?? []) {
      if (step.uses?.toLowerCase().startsWith('actions/checkout@')) {
        if (checkedOut || Object.hasOwn(step.with ?? {}, 'ref')) refuse();
        checkedOut = true;
      }
      if (!step.run) continue;
      walk(parseShell(step.run), node => {
        if (node.type !== 'CallExpr' || !node.args.length) return;
        const [executable, ...args] = node.args.map(shellWord);
        if (executable?.split('/').at(-1) === 'git') {
          if (!safeGit.has(args.join(' '))) refuse();
        } else if (!commands.has(executable!)) refuse();
      });
    }
  }
}

test('a renamed mapped test fails the checkout case', () => {
  const ran = new Set(['renamed test']);
  assert.throws(() => checkoutCaseResult('T10d', new Set(), ran), /missing mapped service test for T10d/,
    'renamed mapped test accepted');
});

test('an unlisted checkout case needs mapped tests', () => {
  assert.throws(() => checkoutCaseResult('unmapped' as Parameters<typeof checkoutCaseResult>[0], new Set(), new Set()),
    /no tests mapped/, 'unlisted case accepted');
});

test('a complete mapped checkout case passes', () => {
  assert.equal(checkoutCaseResult('T10d', new Set(), new Set(['a delivery address in the body is never contacted'])),
    'PASS T10d', 'mapped case did not pass');
});

test('an expected unavailable case still requires its mapped contract result', () => {
  assert.equal(checkoutCaseResult('T5a', new Set(['testFeeMismatch']), new Set()),
    'NOT RUN T5a: not on this head', 'missing absence reason');
  assert.throws(() => checkoutCaseResult('T5a', new Set(), new Set()), /missing mapped contract test for T5a/,
    'missing contract result accepted');
});

test('a qualified read-only git command can identify the checkout', () => {
  assert.doesNotThrow(() => checkCheckoutWorkflow('jobs: { check: { steps: [{run: "/usr/bin/git rev-parse HEAD"}] } }'),
    'qualified read-only command refused');
});

test('acceptance runs only the checked-out revision', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/services.yml', import.meta.url), 'utf8');
  checkCheckoutWorkflow(workflow);
});

for (const [label, step] of [
  ['fetch', '- run: |\n    git fetch origin main'],
  ['merge', '- run: |\n    git merge alternate'],
  ['cherry-pick', '- run: |\n    git cherry-pick --no-commit FETCH_HEAD'],
  ['qualified cherry-pick', '- run: |\n    /usr/bin/git cherry-pick HEAD'],
  ['hard reset', '- run: |\n    git reset --hard origin/main'],
  ['restore source', '- run: |\n    git restore --source origin/main -- .'],
  ['short restore source', '- run: |\n    git restore -s main .'],
  ['environment command', '- run: |\n    env GIT_TRACE=1 git fetch origin main'],
  ['variable command', '- run: |\n    g=git; $g fetch origin main'],
  ['quoted variable command', '- run: |\n    G=git; "${G}" fetch origin main'],
  ['command builtin', '- run: |\n    command git fetch origin main'],
  ['privileged command', '- run: |\n    sudo git fetch origin main'],
  ['shell command', '- run: |\n    bash -c "git fetch"'],
  ['evaluated command', '- run: |\n    eval "git fetch"'],
  ['argument command', '- run: |\n    xargs git fetch'],
  ['worktree', '- run: |\n    git worktree add sibling main'],
  ['read tree', '- run: |\n    git read-tree -u main'],
  ['apply', '- run: |\n    git apply changes.patch'],
  ['pull request checkout', '- run: |\n    gh pr checkout 1'],
  ['second checkout with a revision', '- uses: actions/checkout@v7\n- uses: actions/checkout@v7\n  with:\n    ref: alternate'],
] as const) {
  test('rejects another revision in a workflow ' + label, () => {
    const workflow = 'jobs:\n  services:\n    steps:\n' + step.split('\n').map(line => '      ' + line).join('\n');
    assert.throws(() => checkCheckoutWorkflow(workflow), /another revision entered the checkout/, label + ' accepted');
  });
}

test('container checks require startup, four running services, isolation and a matched order', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-containers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = 'acceptance-test';
  const orderId = '0x' + '1'.repeat(64);
  writeFileSync(join(dir, 'pnpm'), `#!/bin/sh
case "$1" in
  stack:up) test "$PROBE" != startup ;;
  check:isolation) test "$PROBE" = empty || echo 'isolation check: all passed' ;;
  *) exit 2 ;;
esac\n`, { mode: 0o700 });
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
case "$*" in
  *' ps '*) printf '%s\\n' buyer-agent provider-alpha provider-beta; test "$PROBE" = services || echo vault-release ;;
  *'set-policy') echo '{}' ;;
  *'create-order') if test "$PROBE" = malformed; then echo 'sample-marker'; else echo '{"orderId":"${orderId}"}'; fi ;;
  *'smoke-release.ts '*) if test "$PROBE" = order; then echo '{}'; elif test "$PROBE" = status; then echo '{"orderId":"${orderId}","winner":"alpha","fee":"3000000","bankStatus":"PENDING"}'; else echo '{"orderId":"${orderId}","winner":"alpha","fee":"3000000","bankStatus":"CHECK_MATCHED"}'; fi ;;
  *) exit 2 ;;
esac\n`, { mode: 0o700 });
  const script = fileURLToPath(new URL('../scripts/ci-checkout-containers.ts', import.meta.url));
  const run = (probe: string, projectName = project, image = 'local-services:' + projectName) => spawnSync(process.execPath, ['--input-type=module', '-e',
    'const {runCheckoutContainers} = await import(process.argv[1]); try {runCheckoutContainers()} catch (e) {console.error(e.message);process.exitCode=1}', script],
  { encoding: 'utf8', env: { ...process.env, PATH: dir + ':' + process.env.PATH, PROBE: probe, COMPOSE_PROJECT_NAME: projectName, EUTHYNA_IMAGE: image } });
  for (const [probe, message] of [
    ['startup', 'stack startup failed'], ['services', 'four running services required'],
    ['empty', 'missing isolation result'], ['malformed', 'invalid container response'], ['order', 'missing matched order result'], ['status', 'missing matched order result'],
  ] as const) {
    const result = run(probe);
    assert.equal(result.status, 1, probe + ' accepted');
    assert.equal(result.stderr.trim(), message);
    assert.equal(result.stdout, '');
  }
  const mismatched = run('clean', project, 'local-services:other');
  assert.equal(mismatched.status, 1, 'unrelated image accepted');
  assert.equal(mismatched.stderr.trim(), 'a dedicated acceptance project and image are required');
  assert.equal(mismatched.stdout, '');
  const unscoped = run('clean', 'shared-project');
  assert.equal(unscoped.status, 1, 'shared project accepted');
  assert.equal(unscoped.stderr.trim(), 'a dedicated acceptance project and image are required');
  assert.equal(unscoped.stdout, '');
  const result = run('clean');
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), 'Container checks: four services running, isolation passed, buyer order CHECK_MATCHED');
});
