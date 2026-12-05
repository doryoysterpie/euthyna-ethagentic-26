import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cachePathFor, runMode } from '../scripts/outage.ts';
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
