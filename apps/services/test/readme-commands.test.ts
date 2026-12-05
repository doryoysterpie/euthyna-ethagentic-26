import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
