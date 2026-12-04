// Both sides of the transport handoff, each with the process killed by SIGKILL.
//
// logged: killed after the PENDING row commits and before the transport is called. The transport
// was not called and no request reached the provider.
// handed: killed after the transport was called and before the row was marked DISPATCHED.
//
// On both sides the row stays PENDING, the counter does not count it, and a client created on the
// same store after the restart marks it INDETERMINATE. The next send is DISPATCHED and counted.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const ALPHA = '0x00000000000000000000000000000000000a1a1a';
const T = 1_800_000_000n;
const PAYLOAD = { x: 'restart' };
const src = (f: string) => pathToFileURL(join(import.meta.dirname, '..', 'src', f)).href;

for (const step of ['logged', 'handed'] as const) {
  test(`a process killed at ${step}: the row stays PENDING and uncounted; after a restart it is INDETERMINATE and the next send is counted`, async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    });
    const url = await new Promise<string>((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    try {
      const dir = mkdtempSync(join(tmpdir(), 'outbound-restart-'));
      const file = join(dir, 'vault.sqlite');
      const marker = join(dir, 'transport-called');
      const setup = new DatabaseSync(file);
      migrateVaultStore(setup);
      seedRoutes(setup, [{ providerSigner: ALPHA, baseUrl: url, payoutAddress: '0x0000000000000000000000000000000000000001' }]);
      setup.close();

      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { appendFileSync } from 'node:fs';
           import { DatabaseSync } from 'node:sqlite';
           import { manualClock } from '${src('clock.ts')}';
           import { createOutboundClient } from '${src('vault/outbound.ts')}';
           const db = new DatabaseSync(${JSON.stringify(file)});
           const transport = (input, init) => { appendFileSync(${JSON.stringify(marker)}, 'called\\n'); return new Promise(() => {}); };
           await createOutboundClient(db, manualClock(${T}n), transport).send('${ALPHA}', 'POST', '/deliver', ${JSON.stringify(PAYLOAD)});`,
        ],
        { encoding: 'utf8', env: { ...process.env, OUTBOUND_STOP_AT: step } },
      );
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      if (step === 'logged') assert.equal(existsSync(marker), false, 'the transport was called');
      else assert.equal(readFileSync(marker, 'utf8'), 'called\n', 'the transport was not called exactly once');
      assert.deepEqual(hits, [], 'a request reached the provider');

      const db = new DatabaseSync(file);
      const read = db.prepare('SELECT id, provider_signer, method, path, body_bytes, sent_at, state FROM outbound_requests ORDER BY id');
      read.setReadBigInts(true);
      const rows = () => read.all().map((r) => ({ ...r }));
      const row = { id: 1n, provider_signer: ALPHA, method: 'POST', path: '/deliver', body_bytes: BigInt(Buffer.byteLength(JSON.stringify(PAYLOAD))), sent_at: -1n, state: 'PENDING' };
      assert.deepEqual(rows(), [row]);

      // Restart: a new client on the same store.
      const client = createOutboundClient(db, manualClock(T + 5n));
      assert.deepEqual(rows(), [{ ...row, state: 'INDETERMINATE' }]);
      assert.deepEqual([client.count(), client.pending(), client.indeterminate()], [0, 0, 1]);

      const res = await client.send(ALPHA, 'POST', '/deliver', PAYLOAD);
      assert.equal(res.status, 200);
      assert.deepEqual(hits, ['POST /deliver']);
      assert.deepEqual(rows(), [{ ...row, state: 'INDETERMINATE' }, { ...row, id: 2n, sent_at: T + 5n, state: 'DISPATCHED' }]);
      assert.deepEqual([client.count(), client.pending(), client.indeterminate()], [1, 0, 1]);
      db.close();
    } finally {
      server.close();
    }
  });
}
