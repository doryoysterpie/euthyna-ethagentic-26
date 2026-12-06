import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { orderSettled, redact, secretsOf, verifyPassed, writeAtomic } from '../src/chain/rehearse.ts';

const KEY = generatePrivateKey();
const URL_ = 'https://sepolia.example.invalid/v2/abcdef0123456789';
const env = { FORK_RPC_URL: URL_, SEPOLIA_RPC_URL: `${URL_}, https://second.example.invalid/k/0011223344556677`, DEPLOYER_PRIVATE_KEY: KEY, RELAYER_PRIVATE_KEY: '' };

test('redact removes every configured URL and key, bare or 0x-prefixed and in any case, and any other URL', () => {
  const secrets = secretsOf(env);
  const text = [
    `HTTP request failed. URL: ${URL_}`,
    `key ${KEY}`,
    `bare ${KEY.slice(2).toUpperCase()}`,
    'error sending request for url (https://other.example.invalid/path?key=zz)',
    'second endpoint 0011223344556677',
  ].join('\n');
  const out = redact(text, secrets);
  for (const s of [URL_, KEY.slice(2).toLowerCase(), 'other.example.invalid', '0011223344556677']) assert.ok(!out.toLowerCase().includes(s.toLowerCase()), 'secret survived redaction (length ' + s.length + ')');
  assert.ok(out.includes('<url>'), 'URL replacement missing');
  assert.ok(out.includes('<redacted>'), 'secret replacement missing');
});

test('redact leaves a transaction hash and plain text as they are', () => {
  const tx = `0x${'ab'.repeat(32)}`;
  assert.equal(redact(`winner beta, fee 4000000, tx ${tx}`, secretsOf(env)), `winner beta, fee 4000000, tx ${tx}`);
});

const TX = `0x${'cd'.repeat(32)}`;
const line = (v: object) => `PASS  something\n${JSON.stringify({ scenario: 'order1', ...v })}\n`;
const good = { ok: true, winner: 'beta', fee: '4000000', txHash: TX, saved: '/tmp/x' };
const expect = { winner: 'beta', fee: '4000000' };

test('orderSettled: exit 0 with every check, the expected winner and fee, a transaction and a saved directory', () => {
  assert.equal(orderSettled({ status: 0, stdout: line(good) }, expect).settled, true);
  for (const [why, run] of [
    ['a nonzero exit', { status: 1, stdout: line(good) }],
    ['a failed check', { status: 0, stdout: line({ ...good, ok: false }) }],
    ['another winner', { status: 0, stdout: line({ ...good, winner: 'alpha' }) }],
    ['another fee', { status: 0, stdout: line({ ...good, fee: '3000000' }) }],
    ['no transaction', { status: 0, stdout: line({ ...good, txHash: undefined }) }],
    ['no saved directory', { status: 0, stdout: line({ ...good, saved: undefined }) }],
    ['no output', { status: 0, stdout: '' }],
    ['a result line that is not JSON', { status: 0, stdout: '{"scenario" x\n' }],
  ] as const) assert.equal(orderSettled(run, expect).settled, false, why);
});

test('verifyPassed: exit 0 and PASS for all three stages; anything else does not pass', () => {
  const rep = (s3: string) => JSON.stringify({ stage1: { status: 'PASS' }, stage2: { status: 'PASS' }, stage3: { status: s3 } });
  assert.deepEqual(verifyPassed({ status: 0, stdout: rep('PASS') }), { passed: true, stages: 'PASS, PASS, PASS' });
  assert.equal(verifyPassed({ status: 1, stdout: rep('PASS') }).passed, false, 'a nonzero exit');
  assert.equal(verifyPassed({ status: 0, stdout: rep('UNCONFIRMED') }).passed, false, 'Stage 3 unconfirmed');
  assert.deepEqual(verifyPassed({ status: 0, stdout: '' }), { passed: false, stages: 'no report' });
  assert.equal(verifyPassed({ status: 0, stdout: '{}' }).passed, false, 'a report with no stages');
});

test('writeAtomic under the file-size limit: a nonzero exit, the old file byte for byte, no other file; then a normal write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearse-write-'));
  const path = join(dir, 'chain.env');
  writeFileSync(path, 'RECORD_CHAIN_ID=1\n');
  const mod = resolve(import.meta.dirname, '..', 'src', 'chain', 'rehearse.ts');
  const code = `import { writeAtomic } from ${JSON.stringify(mod)}; writeAtomic(${JSON.stringify(path)}, 'RECORD_CHAIN_ID=11155111\\n');`;
  const r = spawnSync('sh', ['-c', `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, process.execPath, '--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'the write under the limit succeeded');
  assert.match(r.stderr, /EFBIG/);
  assert.deepEqual(readdirSync(dir), ['chain.env'], 'a file was left beside it');
  assert.equal(readFileSync(path, 'utf8'), 'RECORD_CHAIN_ID=1\n');
  writeAtomic(path, 'RECORD_CHAIN_ID=11155111\n');
  assert.equal(readFileSync(path, 'utf8'), 'RECORD_CHAIN_ID=11155111\n');
  assert.deepEqual(readdirSync(dir), ['chain.env']);
});
