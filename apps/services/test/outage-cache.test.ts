import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cachePathFor, runMode, runnerSettled } from '../scripts/outage.ts';
import { startRpcSwitch } from '../scripts/rpc-switch.ts';

test('failover needs a newly written receipt cache and preserves the previous one on refusal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-refusal-'));
  const sw = await startRpcSwitch('http://127.0.0.1:1');
  try {
    const input = { verifyctl: join(dir, 'verify.mjs'), manifest: 'manifest', bundle: 'order.json', tx: 'transaction', out: dir };
    writeFileSync(input.verifyctl, "console.log(JSON.stringify({stage1:{status:'PASS'},stage2:{status:'PASS'},stage3:{status:'PASS'},statusLines:[]}));");
    writeFileSync(cachePathFor(input), 'old cache');
    await assert.rejects(runMode(sw, 'failover', input), /receipt cache was not saved/);
    assert.equal(readFileSync(cachePathFor(input), 'utf8'), 'old cache');
  } finally {
    await sw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const fault of ['none', 'child failure', 'empty file', 'directory']) {
  test('receipt cache publication with ' + fault, async t => {
    const out = mkdtempSync(join(tmpdir(), 'receipt-publication-'));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const sw = await startRpcSwitch('http://127.0.0.1:1');
    t.after(() => sw.close());
    const verifyctl = join(out, 'verify.mjs');
    const input = { verifyctl, out, manifest: 'manifest', bundle: 'order.json', tx: 'transaction' };
    const content = fault === 'empty file' ? '' : 'new receipt';
    writeFileSync(verifyctl, [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "const file = process.argv[process.argv.indexOf('--save-cache') + 1];",
      fault === 'directory' ? 'mkdirSync(file);' : 'writeFileSync(file, ' + JSON.stringify(content) + ');',
      "const stage = { status: 'PASS' };",
      'console.log(JSON.stringify({stage1:stage,stage2:stage,stage3:stage,statusLines:[]}));',
      fault === 'child failure' ? 'process.exitCode = 1;' : '',
    ].join('\n'));
    const cache = cachePathFor(input);
    writeFileSync(cache, 'prior receipt');
    const run = runMode(sw, 'failover', input);
    if (fault === 'empty file' || fault === 'directory') {
      await assert.rejects(run, { message: 'receipt cache was not saved' });
    } else {
      assert.equal((await run).exitCode, fault === 'none' ? 0 : 1);
    }
    assert.ok(readFileSync(cache, 'utf8') === (fault === 'none' ? content : 'prior receipt'),
      'published receipt differs');
    assert.ok(!readdirSync(out).some(name => name.startsWith('.cache-')), 'staged receipt remained');
  });
}

test('a settled result requires exactly one complete transaction hash string', () => {
  const tx = '0x' + 'Ab'.repeat(32);
  const check = (txHash: unknown) => runnerSettled({
    status: 0, stdout: JSON.stringify({ scenario: 'order1', ok: true, txHash }),
  });
  assert.equal(check(tx), true, 'complete transaction missing');
  for (const invalid of [[tx], 'prefix' + tx, tx + 'suffix']) {
    assert.equal(check(invalid), false, 'invalid transaction accepted');
  }
});
