// scripts/deploy-local.ts never prints an argument it was given: an unknown option, a second
// positional argument or an --rpc that is not an http or https URL exits 2 with the usage line, and
// a chain that cannot be reached exits 1 with a fixed message that names the --rpc option only.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '..', 'scripts', 'deploy-local.ts');
const MARKER = 'argument-marker';
const USAGE = 'usage: deploy-local.ts [--rpc http(s)://...] [--contracts-out DIR] [--manifest PATH] [--chain-env PATH] [--addresses PATH] [--versions DIR]\n';

function run(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-local-args-'));
  const word = (c: string) => `0x${c.repeat(40)}`;
  const addresses = join(dir, 'addresses.json');
  writeFileSync(addresses, JSON.stringify({ bankAuthority: word('1'), releaseAuthority: word('2'), buyerAgent: word('3'), providers: { alpha: { signer: word('4'), payout: word('5') }, beta: { signer: word('6'), payout: word('7') } } }));
  const outs = ['--addresses', addresses, '--manifest', join(dir, 'manifest.json'), '--chain-env', join(dir, 'chain.env'), '--versions', join(dir, 'versions')];
  const r = spawnSync(process.execPath, [script, ...args, ...outs], { encoding: 'utf8' });
  return { ...r, wrote: existsSync(join(dir, 'versions')) };
}

for (const [what, args] of [
  ['an unknown option', [`--${MARKER}`]],
  ['a positional argument', [MARKER]],
  ['an --rpc that is not an http or https URL', ['--rpc', `ftp://${MARKER}@127.0.0.1/`]],
] as const) {
  test(`${what}: exit 2 with the usage line, without quoting it, and nothing written`, () => {
    const r = run([...args]);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, USAGE);
    assert.equal(r.wrote, false);
  });
}

test('a chain that cannot be reached: exit 1 with a fixed message naming --rpc, without the URL, and nothing written', () => {
  const r = run(['--rpc', `http://user:${MARKER}@127.0.0.1:9/${MARKER}`]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'deploy-local: the deployment through --rpc failed (HttpRequestError)\n');
  assert.ok(!r.stderr.includes(MARKER) && !r.stderr.includes('127.0.0.1'), 'the URL was printed');
  assert.equal(r.wrote, false);
});
