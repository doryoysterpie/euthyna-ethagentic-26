import assert from 'node:assert/strict';
import { CASES, requiredParts } from '../scripts/acceptance-plan.ts';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('matching contract test lines from a failed command cannot pass acceptance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acceptance-command-'));
  const names = ['FeeMismatch', 'RecipientMismatch', 'OrderBindingMismatch', 'QuoteExpired', 'MandateExpired', 'OrderAlreadySettled'];
  writeFileSync(join(dir, 'forge'), [
    '#!/bin/sh', ...names.map((name) => `echo '[PASS] test${name}()'`),
    'echo private-marker >&2', 'exit 7',
  ].join('\n'), { mode: 0o700 });
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'foundry', '--out', join(dir, 'out')], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8',
  });
  assert.equal(r.status, 1, 'failed contract command');
  assert.match(r.stdout, /contract tests exited 7/);
  assert.doesNotMatch(r.stdout + r.stderr, /private-marker/);
});


test('a stage subset requires explicit partial mode before writing any output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stages-'));
  writeFileSync(join(dir, 'forge'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const out = join(dir, 'results');
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/acceptance.ts'), '--stages', 'foundry', '--out', out], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /use --partial with a stage subset/);
  assert.ok(!existsSync(out), 'refusal created output');
});

test('a case needs every named part, even when the observed parts passed', async () => {
  const { caseStatus } = await import('../scripts/acceptance-parts.ts');
  const expected = [{ stage: 'services', part: 'one' }, { stage: 'containers', part: 'two' }];
  const all = new Set(['services', 'containers']);
  assert.equal(caseStatus(expected, [], all), 'NOT RUN');
  assert.equal(caseStatus(expected, [{ part: 'one', ok: true }, { part: 'one', ok: true }], all), 'FAIL');
  assert.equal(caseStatus(expected, [{ part: 'one', ok: true }], all), 'FAIL');
  assert.equal(caseStatus(expected, [{ part: 'one', ok: true }], new Set(['services'])), 'PARTIAL');
  assert.equal(caseStatus(expected, expected.map(p => ({ ...p, ok: true })), all), 'PASS');
});

test('image tags distinguish simultaneous projects', async () => {
  const { imageFor } = await import('../scripts/acceptance-parts.ts');
  assert.notEqual(imageFor('run-a'), imageFor('run-b'), 'project images collide');
});

test('the isolation matchers recognize the store and key checks printed by the checker', async () => {
  const { keyIsolationLine, storeIsolationLine } = await import('../scripts/acceptance-parts.ts');
  const { fixture, runChecker, apply } = await import('../scripts/isolation-fixture.ts');
  const { root, stub } = fixture();
  try {
    const matched = (lines: string[], status: string, filter: (line: string) => boolean) =>
      lines.filter(line => line.startsWith(status + '  ') && filter(line.slice(status.length + 2))).length;
    const good = runChecker(root, stub);
    assert.equal(good.status, 0);
    assert.equal(matched(good.lines, 'PASS', storeIsolationLine), 2, 'store successes');
    assert.equal(matched(good.lines, 'PASS', keyIsolationLine), 16, 'key, clock and mount successes');
    apply(stub, { service: 'vault-release', kind: 'open', fault: 'fails' });
    for (const kind of ['open', 'names', 'clock', 'mount', 'relayer'] as const)
      apply(stub, { service: 'buyer-agent', kind, fault: 'fails' });
    writeFileSync(join(stub, 'provider-beta.names.out'), 'unexpected');
    const bad = runChecker(root, stub);
    assert.equal(bad.status, 1);
    assert.equal(matched(bad.lines, 'FAIL', storeIsolationLine), 2, 'store refusals');
    assert.equal(matched(bad.lines, 'FAIL', keyIsolationLine), 5, 'key, clock and mount refusals');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a complete run requires every case to pass', async () => {
  const { completed } = await import('../scripts/acceptance-parts.ts');
  assert.equal(completed(['PASS', 'NOT RUN']), false, 'accepted a missing case');
  assert.equal(completed(['PASS', 'PARTIAL']), false, 'accepted an incomplete case');
  assert.equal(completed(['FAIL', 'PASS']), false);
  assert.equal(completed([]), false);
  assert.equal(completed(['PASS', 'PASS']), true);
});

test('a partial run prints a partial summary and exits nonzero for incomplete cases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-'));
  const names = ['FeeMismatch', 'RecipientMismatch', 'OrderBindingMismatch', 'QuoteExpired', 'MandateExpired', 'OrderAlreadySettled'];
  writeFileSync(join(dir, 'forge'), ['#!/bin/sh', ...names.map(name => `echo '[PASS] test${name}()'`)].join('\n'), { mode: 0o700 });
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'foundry', '--out', join(dir, 'out')], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8',
  });
  assert.equal(r.status, 1, 'incomplete partial run succeeded');
  assert.match(r.stdout, /^NOT RUN/m);
  assert.match(r.stdout, /^PARTIAL/m);
  assert.match(r.stdout, /^partial stages: foundry/m);
  assert.doesNotMatch(r.stdout, /^acceptance:/m);
  assert.doesNotMatch(r.stdout, /^service tests:/m, 'unrun service counts printed');
});

for (const [result, status, line] of [
  ['complete', 0, /^PASS +T1$/m],
  ['failed', 1, /^FAIL +T1$/m],
  ['absent', 1, /^NOT RUN +T1$/m],
] as const) {
  test(`the full command reports ${result} stage data and exits ${status}`, () => {
    const out = mkdtempSync(join(tmpdir(), 'acceptance-full-'));
    const r = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import',
      join(import.meta.dirname, 'acceptance-stage-stub.mjs'), join(import.meta.dirname, '../scripts/acceptance.ts'), '--out', out], {
      encoding: 'utf8', env: { ...process.env, STUB_RESULT: result },
    });
    assert.match(r.stdout, line, 'expected case status');
    assert.equal(r.status, status, 'full command exit');
  });
}

test('cleanup removes the exact image built before startup failed', () => {
  const out = mkdtempSync(join(tmpdir(), 'cleanup-'));
  const log = join(out, 'commands');
  const env: NodeJS.ProcessEnv = { ...process.env, STUB_COMMANDS: log, STUB_BUILT: 'no' };
  delete env.EUTHYNA_IMAGE;
  delete env.COMPOSE_PROJECT_NAME;
  const r = spawnSync(process.execPath, ['--import', join(import.meta.dirname, 'acceptance-stack-stub.mjs'),
    join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'containers', '--out', out], { encoding: 'utf8', env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /docker compose up -d --wait exited 1/, 'reached stack startup');
  const manifest = JSON.parse(readFileSync(join(out, 'deployment-manifest.anvil.json'), 'utf8'));
  assert.equal(manifest.fixture, 'local deployment', 'run used an unrelated manifest');
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const built = calls.find(c => c.args[0] === 'compose' && c.args[1] === 'build');
  assert.match(built.image, /^local-services:acceptance-/);
  assert.deepEqual(calls.filter(c => c.args[0] === 'image' && c.args[1] === 'rm').map(c => c.args),
    [['image', 'rm', built.image]], 'removed the built tag');
});

test('the full command reports mixed outcomes in the transcript and saved summary', t => {
  const out = mkdtempSync(join(tmpdir(), 'acceptance-report-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const command = join(import.meta.dirname, '../scripts/acceptance.ts');
  const stub = join(import.meta.dirname, 'acceptance-stage-stub.mjs');
  const args = ['--experimental-test-module-mocks', '--import', stub, command, '--out', out];
  const options = { encoding: 'utf8' as const, env: { ...process.env, STUB_RESULT: 'mixed' } };
  const result = spawnSync(process.execPath, args, options);
  assert.equal(result.status, 1, 'mixed stages succeeded');
  const lines = result.stdout.trimEnd().split('\n');
  const file = JSON.parse(readFileSync(join(out, 'acceptance-summary.json'), 'utf8'));
  const stages = ['foundry', 'services', 'containers', 'outage'];
  assert.deepEqual(file.stages, stages, 'saved stages changed');
  const ids = file.summary.map((row: { case: string }) => row.case);
  assert.deepEqual(ids, [...CASES], 'saved cases changed');
  const failed = file.summary.find((row: { case: string }) => row.case === 'T1');
  const omitted = file.summary.find((row: { case: string }) => row.case === 'T3');
  const covered = file.summary.find((row: { case: string }) => row.case === 'T4');
  assert.equal(failed.status, 'FAIL');
  assert.equal(omitted.status, 'NOT RUN');
  assert.equal(covered.status, 'PASS');
  assert.equal(typeof omitted.notCovered, 'string', 'missing coverage note in summary');
  assert.deepEqual(lines.filter(line => line.startsWith('          not covered:')), ['          not covered: ' + covered.notCovered]);
  const partNames = requiredParts('T1').map(p => p.part);
  assert.deepEqual(failed.parts.map((p: { part: string }) => p.part), partNames, 'saved part list changed');
  assert.deepEqual(lines.filter(line => line.startsWith('          FAIL ')), [
    '          FAIL ' + partNames[0] + ': fixture failure',
    '          FAIL ' + partNames[1],
  ], 'failed part details changed');
  assert.equal(lines.at(-2), 'service tests: tests 5, pass 4, fail 1', 'service counts changed');
  const ran = CASES.length - 1;
  assert.equal(lines.at(-1), `acceptance: ${ran} cases run, ${ran - 1} pass, 1 fail, 1 not run`, 'full totals changed');
  const partial = spawnSync(process.execPath, [...args, '--partial'], options);
  assert.equal(partial.status, 1);
  assert.equal(partial.stdout.trimEnd().split('\n').at(-1),
    `partial stages: ${stages.join(', ')}, ${ran} cases run, 1 fail`, 'partial totals changed');
});

test('cleanup preserves an image that existed before the run', t => {
  const dir = mkdtempSync(join(tmpdir(), 'prior-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prior = join(dir, 'prior');
  writeFileSync(prior, 'present');
  const calls = join(dir, 'calls');
  const result = spawnSync(process.execPath, ['--import', join(import.meta.dirname, 'acceptance-stack-stub.mjs'),
    join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'containers', '--out', join(dir, 'out')],
    { encoding: 'utf8', env: { ...process.env, STUB_COMMANDS: calls, STUB_PRIOR_IMAGE: prior, STUB_BUILT: 'no' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /docker compose up -d --wait exited 1/, 'did not reach stack startup');
  const commands = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line).args.join(' '));
  assert.ok(commands.includes('compose down -v'), 'did not reach cleanup');
  assert.ok(existsSync(prior), 'cleanup removed a pre-existing image');
});

test('two container runs with the same output directory publish under different roots', t => {
  const out = mkdtempSync(join(tmpdir(), 'repeat-deployment-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const log = join(out, 'deployments.jsonl');
  for (let i = 0; i < 2; i++) {
    const run = spawnSync(process.execPath, ['--import', join(import.meta.dirname, 'acceptance-stack-stub.mjs'),
      join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'containers', '--out', out],
    { encoding: 'utf8', env: { ...process.env, STUB_COMMANDS: join(out, 'commands'), STUB_DEPLOYMENTS: log } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /docker compose up -d --wait exited 1/, 'did not reach stack startup');
  }
  const roots = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(roots.length === 2 && roots.every(root => typeof root === 'string' && root.startsWith(out + '/') && existsSync(root)) &&
    roots[0] !== roots[1], 'container runs reused the deployment root');
});

for (const [label, deployEnv] of [
  ['a multi-line publication path', { STUB_DEPLOY_PATH: join(tmpdir(), 'first') + '\nsecond' }],
  ['a relative publication path', { STUB_DEPLOY_PATH: 'publication' }],
  ['a failed deployment with an absolute publication path', { STUB_DEPLOY_STATUS: '7' }],
] as const) {
  test('container acceptance refuses ' + label + ' before building', t => {
    const out = mkdtempSync(join(tmpdir(), 'deploy-result-'));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const log = join(out, 'commands');
    const result = spawnSync(process.execPath, ['--import', join(import.meta.dirname, 'acceptance-stack-stub.mjs'),
      join(import.meta.dirname, '../scripts/acceptance.ts'), '--partial', '--stages', 'containers', '--out', out],
    { encoding: 'utf8', env: { ...process.env, ...deployEnv, STUB_COMMANDS: log } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /local deployment failed/, 'deployment refusal missing');
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(!calls.some(call => call.args[0] === 'compose' && call.args[1] === 'build'), 'built after deployment refusal');
  });
}

test('verification parts attach the diagnostic only to failed checks', async () => {
  const { verificationParts } = await import('../scripts/acceptance-stages.ts');
  const results = verificationParts('T1', 'order', {
    stage1: { status: 'PASS', failures: [] },
    stage2: { status: 'FAIL', failures: [] },
    stage3: { status: 'PASS', failures: [{ code: 'unexpected' }] },
  }, ['PASS', 'PASS', 'PASS']);
  assert.equal(Object.hasOwn(results[0]!, 'detail'), false, 'passing verification has a failure detail');
  for (const part of results.slice(1)) {
    assert.equal(part.ok, false);
    assert.equal(part.detail, 'unexpected verification result');
  }
});
