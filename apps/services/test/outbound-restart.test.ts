// A process stopped after its outbound log row commits and before the transport is called leaves
// a PENDING row: it is not counted as a request, and nothing reached the provider. After a restart
// on the same store the next send is DISPATCHED and counted, and the PENDING row stays as it was.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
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

test('a process killed between the PENDING commit and the transport: one PENDING row, count 0, no request; after a restart the next send is counted', async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
  });
  const url = await new Promise<string>((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  try {
    const file = join(mkdtempSync(join(tmpdir(), 'outbound-restart-')), 'vault.sqlite');
    const setup = new DatabaseSync(file);
    migrateVaultStore(setup);
    seedRoutes(setup, [{ providerSigner: ALPHA, baseUrl: url, payoutAddress: '0x0000000000000000000000000000000000000001' }]);
    setup.close();

    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite';
         import { manualClock } from '${src('clock.ts')}';
         import { createOutboundClient } from '${src('vault/outbound.ts')}';
         const db = new DatabaseSync(${JSON.stringify(file)});
         await createOutboundClient(db, manualClock(${T}n)).send('${ALPHA}', 'POST', '/deliver', ${JSON.stringify(PAYLOAD)});`,
      ],
      { encoding: 'utf8', env: { ...process.env, OUTBOUND_STOP_AT: 'logged' } },
    );
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.deepEqual(hits, [], 'a request reached the provider');

    // Restart: a new client on the same store.
    const db = new DatabaseSync(file);
    const rows = () => db.prepare('SELECT id, provider_signer, method, path, body_bytes, sent_at, state FROM outbound_requests ORDER BY id').all().map((r) => ({ ...r }));
    const pendingRow = { id: 1, provider_signer: ALPHA, method: 'POST', path: '/deliver', body_bytes: Buffer.byteLength(JSON.stringify(PAYLOAD)), sent_at: Number(T), state: 'PENDING' };
    assert.deepEqual(rows(), [pendingRow]);
    const client = createOutboundClient(db, manualClock(T + 5n));
    assert.deepEqual([client.count(), client.pending()], [0, 1]);

    const res = await client.send(ALPHA, 'POST', '/deliver', PAYLOAD);
    assert.equal(res.status, 200);
    assert.deepEqual(hits, ['POST /deliver']);
    assert.deepEqual(rows(), [pendingRow, { ...pendingRow, id: 2, sent_at: Number(T + 5n), state: 'DISPATCHED' }]);
    assert.deepEqual([client.count(), client.pending()], [1, 1]);
    db.close();
  } finally {
    server.close();
  }
});
