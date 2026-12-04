// scripts/run-order.ts against a stub docker on PATH: a container command that fails, answers
// nothing, or answers something that is not JSON stops the run with a nonzero exit, prints no
// result, writes no run file, and does not quote the answer.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

const script = resolve(import.meta.dirname, '..', 'scripts', 'run-order.ts');
const MARKER = 'stub-answer-marker';

function setUp() {
  const dir = mkdtempSync(join(tmpdir(), 'run-order-commands-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
# args: compose exec -T <service> node <script> <command> ...
case "$STUB_MODE:$6:$7" in
  create-fails:*:create-order) echo "create-order failed" >&2; exit 1 ;;
  create-empty:*:create-order) exit 0 ;;
  *:*:create-order) echo '{"orderId":"0x${'1'.repeat(64)}"}' ;;
  buyer-fails:src/buyer/buyer.ts:*) exit 1 ;;
  buyer-marker:src/buyer/buyer.ts:*) echo "${MARKER}" ;;
  *) echo '{}' ;;
esac
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const address = () => privateKeyToAddress(generatePrivateKey());
  const manifest = join(dir, 'manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({ chainId: 31337, settlementVault: address(), mockUSDC: address(), paymentTokenDecimals: 6, bankAuthority: address(), releaseAuthority: address(), buyerAgent: address() }),
  );
  const contractsOut = join(dir, 'out');
  mkdirSync(join(contractsOut, 'SettlementVault.sol'), { recursive: true });
  writeFileSync(join(contractsOut, 'SettlementVault.sol', 'SettlementVault.json'), JSON.stringify({ abi: [], bytecode: { object: '0x' } }));
  const runs = join(dir, 'runs');
  return { bin, manifest, contractsOut, runs };
}

function run(mode: string) {
  const s = setUp();
  const r = spawnSync(process.execPath, [script, 'order4', '--manifest', s.manifest, '--contracts-out', s.contractsOut, '--out', s.runs, '--rpc', 'http://127.0.0.1:9'], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: mode },
    encoding: 'utf8',
  });
  return { ...r, files: existsSync(s.runs) ? readdirSync(s.runs, { recursive: true }) : [] };
}

for (const [mode, step, said] of [
  ['create-fails', 'create-order', /Command failed/],
  ['create-empty', 'create-order', /create-order: the answer is empty/],
  ['buyer-fails', 'buyer run-order', /Command failed/],
  ['buyer-marker', 'buyer run-order', /buyer run-order: the answer is not JSON/],
] as const) {
  test(`${step} ${mode.endsWith('fails') ? 'fails' : mode.endsWith('empty') ? 'answers nothing' : 'answers something that is not JSON'}: nonzero exit, no result printed, no run file, the answer not quoted`, () => {
    const r = run(mode);
    assert.notEqual(r.status, 0, 'run-order exited 0');
    assert.equal(r.stdout, '', 'a result was printed');
    assert.deepEqual(r.files, [], 'a run file was written');
    assert.match(r.stderr, said);
    assert.ok(!r.stderr.includes(MARKER), 'the answer was quoted');
  });
}
