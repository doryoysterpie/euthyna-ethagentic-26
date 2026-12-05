import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ReplayError, replayFork } from '../scripts/sepolia-fork-replay.ts';

for (const fault of ['upstream', 'manifest', 'neither']) {
  test('fork rehearsal checks the upstream and manifest when the mismatch is ' + fault, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'fork-chain-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (fault !== 'upstream') writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ chainId: fault === 'manifest' ? 31337 : 11155111 }));
    if (fault === 'neither') writeFileSync(join(dir, 'settlements.json'), '{}');
    const methods: string[] = [];
    const rpc = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
      methods.push(method);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? (fault === 'upstream' ? '0x7a69' : '0xaa36a7') : null }));
    });
    rpc.listen(0, '127.0.0.1');
    await once(rpc, 'listening');
    t.after(() => { rpc.closeAllConnections(); return new Promise<void>(resolve => rpc.close(() => resolve())); });
    const address = rpc.address();
    assert.ok(address && typeof address !== 'string');
    const out = join(dir, 'out');
    const run = replayFork('http://127.0.0.1:' + address.port, dir, 'unused', out);
    if (fault === 'neither') {
      await assert.rejects(run, error => error instanceof Error && error.name === 'TransactionNotFoundError',
        'matching chains did not reach the deployment lookup');
      assert.deepEqual(methods, ['eth_chainId', 'eth_getTransactionByHash']);
    } else {
      const expected = fault === 'upstream' ? 'expected Sepolia' : 'expected Sepolia manifest';
      await assert.rejects(run, error => error instanceof ReplayError && error.message === expected, 'wrong chain refusal differs');
      assert.deepEqual(methods, ['eth_chainId'], 'chain check called another method');
    }
    assert.equal(existsSync(out), false, 'chain refusal wrote output');
  });
}
