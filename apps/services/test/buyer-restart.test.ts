// The buyer survives a restart between its release request and the answer. The smoke buyer runs as
// a child process against the test services, which share its real clock. A proxy in front of the
// vault forwards the first POST /release, lets the reservation commit, and then holds the answer;
// the child is killed there. A second child for the same order, started more than a second later,
// goes through the same proxy. The proxy keeps the raw bytes of every POST /release, and the test
// requires the two processes' bodies to be identical to each other and to the body the buyer stored:
// one reservation, one delivery, no 409.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { openStore } from '../src/store.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
const realClock: ReturnType<typeof manualClock> = {
  nowSeconds: () => BigInt(Math.floor(Date.now() / 1000)),
  advance: () => {
    throw new Error('this world runs on the real clock');
  },
};
before(async () => {
  w = await startWorld({ clock: realClock });
});
after(() => w.close());

const script = resolve(import.meta.dirname, '..', 'scripts', 'smoke-release.ts');

/** A proxy to the vault that forwards everything, keeps the raw bytes of each POST /release, and holds the answer to the first. */
function holdingProxy(onHeld: () => void): Promise<{ url: string; server: Server; bodies: Buffer[] }> {
  const bodies: Buffer[] = [];
  let held = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const init: RequestInit = { method: req.method! };
    if (req.method === 'POST') Object.assign(init, { body, headers: { 'content-type': 'application/json' } });
    const upstream = await fetch(`${w.urls.vault}${req.url}`, init);
    const text = await upstream.text();
    if (req.method === 'POST' && req.url === '/release') {
      bodies.push(body);
      if (!held) {
        held = true;
        onHeld();
        return; // never answered
      }
    }
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(text);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, bodies })));
}

function buyer(env: NodeJS.ProcessEnv, orderId: string) {
  const child = spawn(process.execPath, [script, orderId], { env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((ok) =>
    child.on('close', (code, signal) => ok({ code, signal, stdout, stderr })),
  );
  return { child, done };
}

test('a buyer killed after its release reserved the order replays the same signed bytes on restart, and the order reaches CHECK_MATCHED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-restart-'));
  mkdirSync(join(dir, 'data', 'buyer'), { recursive: true });
  const addresses = join(dir, 'addresses.json');
  writeFileSync(addresses, JSON.stringify(w.pinned));
  const env = {
    ADDRESSES_FILE: addresses,
    DATA_DIR: join(dir, 'data'),
    RECORD_CHAIN_ID: String(w.domain.chainId),
    RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
    BUYER_AGENT_PRIVATE_KEY: w.keys.buyer,
    PROVIDER_ALPHA_URL: w.urls.alpha,
    PROVIDER_BETA_URL: w.urls.beta,
  };
  const { orderId } = w.newOrder();

  let first!: ReturnType<typeof buyer>;
  const proxy = await holdingProxy(() => first.child.kill('SIGKILL'));
  let second!: Awaited<ReturnType<typeof buyer>['done']>;
  let reserved!: ReturnType<typeof readReservation>;
  let before!: ReturnType<World['counts']>;
  try {
    first = buyer({ ...env, VAULT_URL: proxy.url }, orderId);
    const killed = await first.done;
    assert.equal(killed.signal, 'SIGKILL', `the first buyer was not stopped at the held answer: ${killed.stdout}${killed.stderr}`);
    reserved = readReservation(w.vaultDb, orderId);
    assert.equal(reserved?.state, 'DELIVERED', 'starting state: the vault delivered, the buyer never saw the answer');
    assert.equal(proxy.bodies.length, 1, 'starting state: one POST /release captured');
    // Signing again a second later would give a new acceptance and a 409.
    await new Promise((r) => setTimeout(r, 1100));
    before = w.counts();
    second = await buyer({ ...env, VAULT_URL: proxy.url }, orderId).done;
  } finally {
    proxy.server.close();
  }
  assert.equal(second.code, 0, second.stdout + second.stderr);
  const out = JSON.parse(second.stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;
  assert.equal(out.release, 200);
  assert.equal(out.replayed, true);
  assert.equal(out.bankStatus, 'CHECK_MATCHED');
  assert.equal(readReservation(w.vaultDb, orderId)?.releaseRequestHash, reserved!.releaseRequestHash);
  const afterCounts = w.counts();
  assert.equal(afterCounts.reservations, before.reservations);
  assert.equal(afterCounts.alphaDeliveries + afterCounts.betaDeliveries, before.alphaDeliveries + before.betaDeliveries, 'a second delivery');

  // The restarted process's first POST /release, and its retry, carry exactly the first process's
  // bytes, and those are the bytes stored before the first send.
  assert.equal(proxy.bodies.length, 3, 'the first process sent one POST /release and the second sent two');
  const [firstSent, replayed, retried] = proxy.bodies as [Buffer, Buffer, Buffer];
  assert.ok(replayed.equals(firstSent), `the restarted process sent other bytes: ${replayed.length} against ${firstSent.length}`);
  assert.ok(retried.equals(firstSent), 'the restarted process retried with other bytes');
  const stored = openStore(join(dir, 'data', 'buyer', 'buyer.sqlite'));
  const kept = (stored.prepare('SELECT body FROM releases WHERE order_id = ?').get(orderId) as { body: string } | undefined)?.body;
  stored.close();
  assert.ok(kept !== undefined && Buffer.from(kept, 'utf8').equals(firstSent), 'the stored body is not the body first sent');
});
