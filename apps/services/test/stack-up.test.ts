// docker/up.sh runs Docker only for a deployment directory that holds manifest.json and chain.env,
// neither empty, with chain.env exactly what deploy-local writes for that manifest. Each refusal is
// a fixed message and leaves Docker uncalled; a stub on PATH records every Docker call.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { getAddress } from 'viem';
import { chainEnvText } from '../src/chain/outputs.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// Addresses are checksummed, as deploy-local writes them.
const word = (c: string) => getAddress(`0x${c.repeat(40)}`);
const MANIFEST = {
  chainId: 31337, settlementVault: word('a'), mockUSDC: word('b'), paymentTokenDecimals: 6,
  bankAuthority: word('c'), releaseAuthority: word('d'), buyerAgent: word('e'),
  providers: { alpha: { signer: word('1'), payoutRecipient: word('2') }, beta: { signer: word('3'), payoutRecipient: word('4') } },
};
const MANIFEST_TEXT = `${JSON.stringify(MANIFEST, null, 2)}\n`;
const ENV_TEXT = chainEnvText(MANIFEST);

/** A root holding docker/up.sh and docker/secrets, the services and verifier linked in, and a Docker stub. */
function setUp(files: Record<string, string> | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'stack-up-'));
  roots.push(root);
  mkdirSync(join(root, 'docker', 'secrets'), { recursive: true });
  copyFileSync(join(repo, 'docker', 'up.sh'), join(root, 'docker', 'up.sh'));
  for (const d of ['apps', 'packages', 'node_modules']) symlinkSync(join(repo, d), join(root, d));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_CALLS"\n', { mode: 0o755 });
  const calls = join(root, 'docker-calls');
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DOCKER_CALLS: calls };
  delete env.EUTHYNA_DEPLOYMENT_DIR;
  if (files !== undefined) {
    const dir = join(root, 'deployment');
    mkdirSync(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    env.EUTHYNA_DEPLOYMENT_DIR = dir;
  }
  const r = spawnSync('sh', [join(root, 'docker', 'up.sh')], { encoding: 'utf8', env });
  return { ...r, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
}

const refused = (fault: string) => `stack:up refused: ${fault}. Set EUTHYNA_DEPLOYMENT_DIR to the directory deploy-local printed.\n`;

for (const [what, files, stderr] of [
  ['EUTHYNA_DEPLOYMENT_DIR unset', undefined, 'stack:up refused: EUTHYNA_DEPLOYMENT_DIR is not set. Set it to the directory deploy-local printed.\n'],
  ['a zero-byte chain.env and no manifest', { 'chain.env': '' }, refused('the deployment directory holds no readable manifest.json')],
  ['a manifest and no chain.env', { 'manifest.json': MANIFEST_TEXT }, refused('the deployment directory holds no readable chain.env')],
  ['an empty manifest.json', { 'manifest.json': '', 'chain.env': ENV_TEXT }, refused('manifest.json in the deployment directory is empty')],
  ['an empty chain.env', { 'manifest.json': MANIFEST_TEXT, 'chain.env': '' }, refused('chain.env in the deployment directory is empty')],
  ['a manifest that is not a manifest', { 'manifest.json': '{"R6_MARKER":1,"R6_MARKER":2}', 'chain.env': ENV_TEXT }, refused('manifest.json in the deployment directory is not a valid manifest')],
  // Both read the same way by the verifier's parser, which takes a key held twice with one value and
  // a 6.0; parseManifest reads the text with parseStrictJson first and refuses each.
  ['a manifest holding chainId twice with the same value', { 'manifest.json': MANIFEST_TEXT.replace('"chainId": 31337,', '"chainId": 31337,\n  "chainId": 31337,'), 'chain.env': ENV_TEXT }, refused('manifest.json in the deployment directory is not a valid manifest')],
  ['a manifest whose paymentTokenDecimals is written 6.0', { 'manifest.json': MANIFEST_TEXT.replace('"paymentTokenDecimals": 6', '"paymentTokenDecimals": 6.0'), 'chain.env': ENV_TEXT }, refused('manifest.json in the deployment directory is not a valid manifest')],
  ['a chain.env naming another vault', { 'manifest.json': MANIFEST_TEXT, 'chain.env': chainEnvText({ ...MANIFEST, settlementVault: word('f') }) }, refused('chain.env does not match manifest.json in the deployment directory')],
  ['a chain.env naming another chain', { 'manifest.json': MANIFEST_TEXT, 'chain.env': chainEnvText({ ...MANIFEST, chainId: 11155111 }) }, refused('chain.env does not match manifest.json in the deployment directory')],
] as const) {
  test(`${what}: refused by a fixed message, and Docker is never called`, () => {
    if (files !== undefined && 'manifest.json' in files && (what.includes('twice') || what.includes('6.0'))) assert.notEqual(files['manifest.json'], MANIFEST_TEXT, 'the edit did not apply');
    const r = setUp(files);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, stderr);
    assert.ok(!r.stderr.includes('R6_MARKER'), 'the manifest text was quoted');
    assert.equal(r.calls, '', 'Docker was called');
  });
}

test('a deployment directory whose chain.env matches its manifest: Docker is called once, with compose up', () => {
  const r = setUp({ 'manifest.json': MANIFEST_TEXT, 'chain.env': ENV_TEXT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.calls, 'compose up -d --wait\n');
});
