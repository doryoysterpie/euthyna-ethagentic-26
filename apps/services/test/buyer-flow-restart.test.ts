// The order runner survives a restart between its release request and the answer. The buyer command
// runs as a child process against the test services, which share its real clock. A proxy in front of
// the vault forwards every request, but holds the answer to the first POST /release after the vault
// has reserved and delivered; the child is killed there. A second child for the same order, started
// more than a second later, sends the stored release body byte for byte, asks no provider for a new
// quote, and settles the order: one reservation, one delivery, no 409.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { invoiceFields } from '@euthyna/shared';
import type { BuyerOutcome } from '../src/buyer/flow.ts';
import { manualClock } from '../src/clock.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, startWorld } from './world.ts';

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

const script = resolve(import.meta.dirname, '..', 'src', 'buyer', 'buyer.ts');
const policy = (fee: string, requiredFields: readonly string[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });
const quoteRows = () =>
  (['alpha', 'beta'] as const).reduce((n, p) => n + Number((w.providerDb[p].prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n), 0);

/** A proxy to the vault that forwards everything and records each POST /release body, but never answers the first. */
function holdingProxy(onHeld: () => void): Promise<{ url: string; server: Server; bodies: string[] }> {
  const bodies: string[] = [];
  let held = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const init: RequestInit = { method: req.method! };
    if (req.method === 'POST') Object.assign(init, { body, headers: { 'content-type': 'application/json' } });
    const upstream = await fetch(`${w.urls.vault}${req.url}`, init);
    const text = await upstream.text();
    if (req.method === 'POST' && req.url === '/release') {
      bodies.push(body);
      if (!held) {
        held = true;
        onHeld();
        return;
      }
    }
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(text);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, bodies })));
}

function buyer(env: NodeJS.ProcessEnv, orderId: string) {
  const child = spawn(process.execPath, [script, 'run-order', orderId], { env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((ok) =>
    child.on('close', (code, signal) => ok({ code, signal, stdout, stderr })),
  );
  return { child, done };
}

test('an order runner killed after its release reserved the order replays the same bytes on restart, asks for no new quote and reaches SETTLEABLE with the bank status CHECK_MATCHED', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const dir = mkdtempSync(join(tmpdir(), 'buyer-flow-restart-'));
  mkdirSync(join(dir, 'data', 'buyer'), { recursive: true });
  const addresses = join(dir, 'addresses.json');
  writeFileSync(addresses, JSON.stringify(w.pinned));
  const { orderId } = w.newOrder();

  let first!: ReturnType<typeof buyer>;
  const proxy = await holdingProxy(() => first.child.kill('SIGKILL'));
  const env = {
    SERVICE_ROLE: 'buyer-agent',
    ADDRESSES_FILE: addresses,
    DATA_DIR: join(dir, 'data'),
    RECORD_CHAIN_ID: String(w.domain.chainId),
    RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
    BUYER_AGENT_PRIVATE_KEY: w.keys.buyer,
    PROVIDER_ALPHA_URL: w.urls.alpha,
    PROVIDER_BETA_URL: w.urls.beta,
    VAULT_URL: proxy.url,
  };
  try {
    first = buyer(env, orderId);
    const killed = await first.done;
    assert.equal(killed.signal, 'SIGKILL', `the first run was not stopped at the held answer: ${killed.stdout}${killed.stderr}`);
    const reserved = readReservation(w.vaultDb, orderId);
    assert.equal(reserved?.state, 'DELIVERED', 'starting state: the vault delivered, the runner never saw the answer');

    // Signing again a second later would give a new acceptance and a 409.
    await new Promise((r) => setTimeout(r, 1100));
    const before = { counts: w.counts(), quotes: quoteRows() };
    const second = await buyer(env, orderId).done;
    assert.equal(second.code, 0, second.stdout + second.stderr);
    const out = JSON.parse(second.stdout.trim().split('\n').at(-1)!) as BuyerOutcome;
    assert.equal(out.outcome, 'SETTLEABLE');
    if (out.outcome !== 'SETTLEABLE') return;
    assert.equal(out.winner, 'beta');
    assert.equal(out.bankStatus, 'CHECK_MATCHED');

    assert.equal(proxy.bodies.length, 2);
    assert.equal(proxy.bodies[1], proxy.bodies[0], 'the second run did not send the first body byte for byte');
    assert.equal(quoteRows(), before.quotes, 'the second run asked a provider for a new quote');
    assert.equal(readReservation(w.vaultDb, orderId)?.releaseRequestHash, reserved!.releaseRequestHash);
    const afterCounts = w.counts();
    assert.equal(afterCounts.reservations, before.counts.reservations);
    assert.equal(afterCounts.alphaDeliveries + afterCounts.betaDeliveries, before.counts.alphaDeliveries + before.counts.betaDeliveries, 'a second delivery');
    const sent = JSON.parse(proxy.bodies[0]!) as { acceptance: unknown; releaseRequest: unknown };
    assert.deepEqual(out.bundle.records.acceptance, sent.acceptance);
    assert.deepEqual(out.bundle.records.releaseRequest, sent.releaseRequest);

    const stored = openStore(join(dir, 'data', 'buyer', 'buyer.sqlite'));
    const kept = (stored.prepare('SELECT body FROM releases WHERE order_id = ?').get(orderId) as { body: string } | undefined)?.body;
    stored.close();
    assert.equal(kept, proxy.bodies[0], 'the stored body is not the body first sent');
  } finally {
    proxy.server.close();
  }
});
