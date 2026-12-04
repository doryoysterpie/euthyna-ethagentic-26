// The smoke buyer checks every response it reads. It runs as a child process against the test
// services through one proxy that forwards to the vault and both providers. In each case the proxy
// replaces one stage's answer with a refusal, or with a 200 that lacks the bank status, and the
// buyer must exit 1 naming that stage. With nothing replaced it exits 0.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { manualClock } from '../src/clock.ts';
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

type Upstream = 'vault' | 'alpha' | 'beta';
interface Seen { upstream: Upstream; method: string; path: string; nth: number }
type Replace = (s: Seen) => { status: number; body: string } | undefined;

/** One proxy for the three services: /vault/..., /alpha/..., /beta/... */
function proxy(replace: Replace): Promise<{ url: string; server: Server }> {
  const counts = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const [, upstream, ...rest] = req.url!.split('/') as [string, Upstream, ...string[]];
    const path = `/${rest.join('/')}`;
    const key = `${upstream} ${req.method} ${path}`;
    const nth = (counts.get(key) ?? 0) + 1;
    counts.set(key, nth);
    const init: RequestInit = { method: req.method! };
    if (req.method === 'POST') Object.assign(init, { body: Buffer.concat(chunks), headers: { 'content-type': 'application/json' } });
    const upstreamRes = await fetch(`${w.urls[upstream]}${path}`, init);
    const text = await upstreamRes.text();
    const swap = replace({ upstream, method: req.method!, path, nth });
    const out = swap ?? { status: upstreamRes.status, body: text };
    res.writeHead(out.status, { 'content-type': 'application/json' }).end(out.body);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server })));
}

function runBuyer(env: NodeJS.ProcessEnv, orderId: string) {
  const child = spawn(process.execPath, [script, orderId], { env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((ok) => child.on('close', (code) => ok({ code, stdout, stderr })));
}

const refusal = { status: 503, body: '{"code":"INJECTED"}' };
const cases: Record<string, { stage: string; replace: Replace }> = {
  'mandate refused': { stage: 'mandate', replace: (s) => (s.upstream === 'vault' && s.path.endsWith('/mandate') ? refusal : undefined) },
  'alpha quote refused': { stage: 'quote from alpha', replace: (s) => (s.upstream === 'alpha' && s.path === '/quote' ? refusal : undefined) },
  'release refused': { stage: 'release', replace: (s) => (s.path === '/release' && s.nth === 1 ? refusal : undefined) },
  'release retry refused': { stage: 'release retry', replace: (s) => (s.path === '/release' && s.nth === 2 ? refusal : undefined) },
  'release retry answers other bytes': {
    stage: 'release retry with the same bytes',
    replace: (s) => (s.path === '/release' && s.nth === 2 ? { status: 200, body: '{"receipt":null,"ack":null}' } : undefined),
  },
  'verify refused': { stage: 'verify', replace: (s) => (s.path === '/verify' ? refusal : undefined) },
  'result refused': { stage: 'result', replace: (s) => (s.upstream === 'vault' && s.path.endsWith('/result') ? { status: 400, body: '{"code":"INJECTED"}' } : undefined) },
  'status refused': { stage: 'status', replace: (s) => (s.upstream === 'vault' && s.path.endsWith('/status') ? refusal : undefined) },
  'status without a bank status': { stage: 'bank status present', replace: (s) => (s.upstream === 'vault' && s.path.endsWith('/status') ? { status: 200, body: '{}' } : undefined) },
};

async function attempt(replace: Replace) {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-stages-'));
  mkdirSync(join(dir, 'data', 'buyer'), { recursive: true });
  const addresses = join(dir, 'addresses.json');
  writeFileSync(addresses, JSON.stringify(w.pinned));
  const p = await proxy(replace);
  try {
    const { orderId } = w.newOrder();
    return await runBuyer({
      ADDRESSES_FILE: addresses,
      DATA_DIR: join(dir, 'data'),
      RECORD_CHAIN_ID: String(w.domain.chainId),
      RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
      BUYER_AGENT_PRIVATE_KEY: w.keys.buyer,
      VAULT_URL: `${p.url}/vault`,
      PROVIDER_ALPHA_URL: `${p.url}/alpha`,
      PROVIDER_BETA_URL: `${p.url}/beta`,
    }, orderId);
  } finally {
    p.server.close();
  }
}

test('with every answer passed through, the smoke buyer exits 0 with a bank status', async () => {
  const out = await attempt(() => undefined);
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.equal((JSON.parse(out.stdout.trim().split('\n').at(-1)!) as { bankStatus: string }).bankStatus, 'CHECK_MATCHED');
});

for (const [name, { stage, replace }] of Object.entries(cases)) {
  test(`${name}: the smoke buyer exits 1 naming the stage "${stage}"`, async () => {
    const out = await attempt(replace);
    assert.equal(out.code, 1, `${name}: exit ${out.code}\n${out.stdout}${out.stderr}`);
    assert.equal((JSON.parse(out.stdout.trim().split('\n').at(-1)!) as { failedStage: string }).failedStage, stage);
  });
}
