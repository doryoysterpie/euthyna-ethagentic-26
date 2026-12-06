import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../../..');
const read = (name: string) => readFileSync(join(root, name), 'utf8');
const guide = read('README.md');
const script = 'apps/services/scripts/run-local-orders.sh';
const commands = guide + '\n' + (existsSync(join(root, script)) ? read(script) : '');

test('the guide and its run script name existing script paths', () => {
  const paths = [...commands.matchAll(/(?:^|[\s`"'(])((?:[\w.-]+\/)+[\w.-]+\.(?:sh|mjs|cjs|ts|js))(?=[\s`"')]|$)/gm)].map(m => m[1]!);
  assert.ok(paths.length > 0, 'no script references');
  for (const path of paths) assert.ok(existsSync(join(root, path)), 'missing script: ' + path);
});

test('the guide and its run script name existing package commands', () => {
  const manifests = ['', 'apps/services/', 'packages/shared/', 'packages/verifier/'].map(dir => ({
    dir, ...JSON.parse(read(dir + 'package.json')),
  }));
  let count = 0;
  for (const line of commands.split('\n')) {
    for (const m of line.matchAll(/\bpnpm (?:--silent )?(?:--filter ([\w@/-]+) )?(?:run )?([\w:-]+)/g)) {
      const [, filter, command] = m;
      if (command === 'install' || !command) continue;
      const dir = line.slice(0, m.index).match(/\bcd ([\w/.-]+) &&/)?.[1];
      const manifest = filter ? manifests.find(p => p.name === filter) : manifests.find(p => p.dir === (dir ? dir + '/' : ''));
      assert.ok(manifest && Object.hasOwn(manifest.scripts, command), 'missing package command: ' + command);
      count++;
    }
  }
  assert.ok(count > 0, 'no package commands');
});

test('the run script stops after a failed setup command', () => {
  const sections = read(script).split('\numask 077\n');
  assert.equal(sections.length, 2, 'missing setup boundary');
  const preamble = sections[0]!;
  const result = spawnSync('bash', ['-c', preamble + '\nprintf "setup reached\\n"\nfalse\nprintf "setup continued\\n"'], { encoding: 'utf8' });
  assert.equal(result.stdout, 'setup reached\n', 'failed setup continued');
  assert.equal(result.status, 1);
});

test('stack cleanup refuses a failed image listing', () => {
  const cleanup = read(cleanupPath).match(/^stop_stack\(\) \{[\s\S]*?^\}/m);
  assert.ok(cleanup, 'missing cleanup function');
  const stub = 'docker() { if [[ "$1 $2" == "image ls" ]]; then echo "listing reached" >&2; return 7; fi; return 0; }';
  const result = spawnSync('bash', ['-c', [stub, cleanup[0], 'if stop_stack; then exit 0; else exit 1; fi'].join('\n')], { encoding: 'utf8' });
  assert.equal(result.stderr, 'listing reached\n');
  assert.equal(result.status, 1, 'failed image listing accepted');
});

const examples = Array.from(guide.matchAll(/^```bash\n([\s\S]*?)^```$/gm), m => m[1]!);
const stack = examples.find(block => block.includes('run-order.ts order1'))!;
const rotation = examples.find(block => block.includes('rm -rf docker/secrets'))!;
const cleanupPath = 'apps/services/scripts/demo-cleanup.sh';

function runExample(block: string, mode: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'guide-cleanup-'));
  try {
    mkdirSync(join(cwd, 'contracts'));
    mkdirSync(join(cwd, '.deployments', 'previous'), { recursive: true });
    writeFileSync(join(cwd, '.deployments/previous/manifest.json'), '{}');
    mkdirSync(join(cwd, 'apps/services/scripts'), { recursive: true });
    writeFileSync(join(cwd, cleanupPath), read(cleanupPath));
    const stubs = `
      pnpm() { :; }
      forge() { :; }
      node() { printf 'deployment\\n'; }
      rm() { :; }
      mktemp() { printf 'orders\\n'; }
      docker() {
        case "$1 $2" in
          'compose up') [[ $MODE != failed-up ]] || return 19 ;;
          'compose down')
            if [[ $MODE == rotation && -z \${EUTHYNA_DEPLOYMENT_DIR:-} ]]; then echo 'rotation has no previous deployment' >&2; return 17; fi
            printf '%s\\n' "$*" ;;
          'image ls') printf 'tag-present\\n' ;;
          'image rm') printf 'removed %s\\n' "$3" ;;
        esac
      }
    `;
    return spawnSync('/bin/bash', ['-c', stubs + '\n' + block], {
      cwd, encoding: 'utf8', env: { PATH: '', MODE: mode, COMPOSE_PROJECT_NAME: 'guide-test', EUTHYNA_IMAGE: 'local-services:guide-test' },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('rotation finds the previous deployment in a fresh shell', () => {
  const r = runExample(rotation, 'rotation');
  assert.equal(r.status, 0, 'rotation has no previous deployment');
});

test('a failed compose up tears down the stack', () => {
  const r = runExample(stack, 'failed-up');
  assert.equal(r.status, 19);
  assert.ok(r.stdout.includes('compose down -v'), 'failed up left the stack running');
});

test('normal teardown removes the local image and its tag', () => {
  for (const block of [stack, rotation]) {
    const r = runExample(block, 'cleanup');
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('compose down -v --rmi local'), 'teardown omitted local images');
    assert.ok(r.stdout.includes('removed local-services:'), 'teardown left the tagged image');
  }
});

test('every shell example runs the documented commands for both orders', () => {
  const blocks = Array.from(guide.matchAll(/^```bash\n([\s\S]*?)^```$/gm), m => m[1]);
  assert.ok(blocks.length, 'missing shell examples');
  const cwd = mkdtempSync(join(tmpdir(), 'readme-orders-'));
  const log = join(cwd, 'commands');
  try {
    mkdirSync(join(cwd, 'contracts'));
    mkdirSync(join(cwd, 'apps/services/scripts'), { recursive: true });
    writeFileSync(join(cwd, cleanupPath), read(cleanupPath));
    mkdirSync(join(cwd, '.deployments', 'previous'), { recursive: true });
    writeFileSync(join(cwd, '.deployments/previous/manifest.json'), '{}');
    const evidence = join(cwd, 'apps/web/public/evidence');
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'rpc.json'), JSON.stringify(['https://rpc.test']));
    writeFileSync(join(evidence, 'settlements.json'), JSON.stringify({ 'order1.json': 'live1', 'order4.json': 'live4' }));
    for (const n of [1, 4]) {
      const dir = join(cwd, 'orders', 'order' + n + '-run');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'settlement.json'), JSON.stringify({ txHash: 'local' + n }));
    }
    const shell = [read('apps/services/test/fixtures/readme-shell.sh'), ...blocks].join('\n');
    const runGuide = (deployStatus: number) => spawnSync('bash', ['-c', shell], {
      cwd, encoding: 'utf8', env: { COMMAND_LOG: log, NODE_BIN: process.execPath, DEPLOY_STATUS: String(deployStatus) },
    });
    const run = runGuide(0);
    assert.equal(run.status, 0, 'README command failed');
    const teardown = ['compose rm -sfv', 'compose down -v --rmi local', 'image ls', 'image rm'];
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
      'nvm', 'pnpm install --frozen-lockfile', 'pnpm --filter @euthyna/shared build', 'build-verifier', 'anvil',
      'pnpm keys:generate', 'forge soldeer install', 'forge build', 'deploy', 'compose up --build -d --wait',
      'pnpm check:isolation', 'run order1', 'run order4', 'verify orders/order1-run/AuditBundle.json',
      'verify orders/order4-run/AuditBundle.json', ...teardown, ...teardown, 'rotate', 'pnpm keys:generate',
      'deploy', 'pnpm stack:up', ...teardown, 'verify apps/web/public/evidence/order1.json', 'verify apps/web/public/evidence/order4.json',
    ]);
    writeFileSync(log, '');
    assert.notEqual(runGuide(1).status, 0, 'failed deployment accepted');
    const stopped = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(stopped.filter(line => line === 'deploy').length, 1, 'expected one deployment attempt');
    assert.equal(stopped.at(-1), 'deploy', 'stack command ran after failed deployment');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
