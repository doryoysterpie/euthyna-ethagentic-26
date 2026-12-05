// scripts/run-order.ts against a stub docker on PATH. Every container command's answer is checked:
// one that fails, answers nothing, answers something that is not a JSON object, or answers a policy
// other than the one set stops the run at that step with a nonzero exit; no result is printed, no
// run file is written, no later command runs, and nothing the container printed, on stdout or stderr,
// reaches the host's output. A malformed --invoice is refused before any command runs, without
// quoting it. An outcome naming the wrong winner, or an audit bundle holding an invoice value, stops
// the run at the pre-settle checks: no transaction is attempted and the value is not printed.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

const script = resolve(import.meta.dirname, '..', 'scripts', 'run-order.ts');
const MARKER = 'stub-answer-marker';
const VALUE = 'Northgate Freight Services';
const ORDER = `0x${'1'.repeat(64)}`;

function setUp() {
  const dir = mkdtempSync(join(tmpdir(), 'run-order-commands-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'commands.log');
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
# args: compose exec -T <service> node <script> <command> ...
input=$(cat)
echo "$4 $7" >> "${log}"
key="$STUB_MODE:$4:$7"
case "$key" in
  alpha-fails:provider-alpha:set-policy|create-fails:*:create-order|buyer-fails:buyer-agent:*) echo "${MARKER} out"; echo "${MARKER} err" >&2; exit 1 ;;
  alpha-empty:provider-alpha:set-policy|bank-empty:vault-release:set-policy|create-empty:*:create-order) exit 0 ;;
  alpha-marker:provider-alpha:set-policy|buyer-marker:buyer-agent:*) echo "${MARKER}" ;;
  alpha-other:provider-alpha:set-policy) echo '{"fee":"1","requiredFields":[]}' ;;
  *:provider-*:set-policy) printf '%s\\n' "$input" ;;
  *:vault-release:set-policy) echo '{"policyFile":"/data/vault/policy.json"}' ;;
  *:*:create-order) echo '{"orderId":"${ORDER}"}' ;;
  wrong-winner:buyer-agent:*) echo '{"outcome":"SETTLEABLE","winner":"beta","bankStatus":"CHECK_MATCHED","bundle":{"records":{},"openings":{},"decisionRationale":"x"}}' ;;
  leak:buyer-agent:*) echo '{"outcome":"SETTLEABLE","winner":"alpha","bankStatus":"CHECK_MATCHED","bundle":{"records":{},"openings":{},"decisionRationale":"${VALUE}"}}' ;;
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
  return { dir, bin, manifest, contractsOut, runs, log };
}

function run(mode: string, extra: string[] = []) {
  const s = setUp();
  const r = spawnSync(process.execPath, [script, 'order4', '--manifest', s.manifest, '--contracts-out', s.contractsOut, '--out', s.runs, '--rpc', 'http://127.0.0.1:9', ...extra.map((a) => a.replace('$DIR', s.dir))], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: mode },
    encoding: 'utf8',
  });
  const commands = existsSync(s.log) ? readFileSync(s.log, 'utf8').trim().split('\n') : [];
  return { ...r, files: existsSync(s.runs) ? readdirSync(s.runs, { recursive: true }) : [], commands, dir: s.dir };
}

const ALL = ['provider-alpha set-policy', 'provider-beta set-policy', 'vault-release set-policy', 'vault-release create-order', 'buyer-agent run-order'];

for (const [mode, said, ran] of [
  ['alpha-fails', 'provider-alpha set-policy: the container command exited 1', 1],
  ['alpha-empty', 'provider-alpha set-policy: the answer is empty', 1],
  ['alpha-marker', 'provider-alpha set-policy: the answer is not JSON', 1],
  ['alpha-other', 'provider-alpha set-policy: the policy read back is not the one set', 1],
  ['bank-empty', 'bank set-policy: the answer is empty', 3],
  ['create-fails', 'create-order: the container command exited 1', 4],
  ['create-empty', 'create-order: the answer is empty', 4],
  ['buyer-fails', 'buyer run-order: the container command exited 1', 5],
  ['buyer-marker', 'buyer run-order: the answer is not JSON', 5],
] as const) {
  test(`${mode}: stops at "${said}", nothing printed on stdout, no run file, no later command, no container output on the host`, () => {
    const r = run(mode);
    assert.notEqual(r.status, 0, 'run-order exited 0');
    assert.equal(r.stdout, '', 'a result was printed');
    assert.deepEqual(r.files, [], 'a run file was written');
    assert.equal(r.stderr, `run-order order4: ${said}\n`);
    assert.deepEqual(r.commands, ALL.slice(0, ran), 'the commands run');
    assert.ok(!(r.stdout + r.stderr).includes(MARKER), 'container output reached the host');
  });
}

test('a malformed --invoice is refused before any command runs, without quoting it', () => {
  const s = mkdtempSync(join(tmpdir(), 'run-order-invoice-'));
  const bad = join(s, 'invoice.json');
  writeFileSync(bad, `{"vendor_name": "${MARKER}",`);
  const r = run('ok', ['--invoice', bad]);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'run-order order4: invoice: the file is not JSON\n');
  assert.deepEqual(r.commands, []);
});

test('an invoice that is JSON but not an invoice is refused before any command runs, without quoting it', () => {
  const s = mkdtempSync(join(tmpdir(), 'run-order-invoice-'));
  const bad = join(s, 'invoice.json');
  writeFileSync(bad, JSON.stringify({ vendor_name: MARKER }));
  const r = run('ok', ['--invoice', bad]);
  assert.notEqual(r.status, 0);
  assert.equal(r.stderr, 'run-order order4: invoice: the file is not a valid invoice\n');
  assert.deepEqual(r.commands, []);
});

test('an outcome naming another winner stops at the pre-settle checks: no transaction attempted, no run file', () => {
  const r = run('wrong-winner');
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.files, []);
  assert.match(r.stderr, /^run-order order4: pre-settle checks: failed: winner(, |\n)/);
  assert.doesNotMatch(r.stderr, /settle:/);
});

test('an audit bundle holding an invoice value stops at the pre-settle checks, without printing the value or writing a file', () => {
  const r = run('leak');
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.files, []);
  assert.match(r.stderr, /^run-order order4: pre-settle checks: failed: bundleHoldsNoValue(, |\n)/);
  assert.ok(!r.stderr.includes(VALUE), 'the invoice value was printed');
});
