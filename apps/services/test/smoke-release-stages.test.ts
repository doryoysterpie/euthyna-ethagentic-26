// The smoke buyer checks every response it reads. It runs as a child process against the test
// services through one proxy that forwards to the vault and both providers. In each case the proxy
// replaces one stage's answer with a refusal, a 200 it cannot read, or a 200 without a terminal bank
// status; or changes one record or opening in a real answer, re-signed where a signature would
// otherwise catch it; or a service is stopped or has no address; or no provider is eligible; or the
// clock is out of range. The buyer must exit 1 naming that stage, with the check's code and subject
// for a changed record, and send nothing after it. With nothing replaced it exits 0 with a
// terminal bank status. Alpha's fee is the lower, so alpha is chosen and beta's quote is the losing one.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { manualClock, MAX_SECONDS } from '../src/clock.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { readQuotePolicy } from '../src/provider/store.ts';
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
type Replace = (s: Seen, upstreamBody: string) => { status: number; body: string } | undefined;

/** One proxy for the three services: /vault/..., /alpha/..., /beta/... */
function proxy(replace: Replace, seen: Seen[] = []): Promise<{ url: string; server: Server }> {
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
    seen.push({ upstream, method: req.method!, path, nth });
    const swap = replace({ upstream, method: req.method!, path, nth }, text);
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
  'status not terminal': { stage: 'bank status present', replace: (s) => (s.upstream === 'vault' && s.path.endsWith('/status') ? { status: 200, body: '{"status":"PENDING"}' } : undefined) },
  'verify answers 200 that is not JSON': { stage: 'verify', replace: (s) => (s.path === '/verify' ? { status: 200, body: 'not json' } : undefined) },
  'release answers 200 without a signed receipt': { stage: 'release', replace: (s) => (s.path === '/release' && s.nth === 1 ? { status: 200, body: '{"receipt":{}}' } : undefined) },
};

async function attempt(replace: Replace, env: (proxyUrl: string) => NodeJS.ProcessEnv = () => ({}), seen: Seen[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-stages-'));
  mkdirSync(join(dir, 'data', 'buyer'), { recursive: true });
  const addresses = join(dir, 'addresses.json');
  writeFileSync(addresses, JSON.stringify(w.pinned));
  const p = await proxy(replace, seen);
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
      ...env(p.url),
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

/** A port that was listening a moment ago and is closed now: a stopped service. */
async function closedPort(): Promise<string> {
  const s = createServer();
  const url = await new Promise<string>((ok) => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
  await new Promise((ok) => s.close(ok));
  return url;
}

const lastLine = (stdout: string) => JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;

test('a stopped provider, a provider with no address, a stopped vault: exit 1 naming the stage, with the transport error', async () => {
  const stopped = await closedPort();
  const runs: Array<[string, string, (u: string) => NodeJS.ProcessEnv]> = [
    ['alpha stopped', 'quote from alpha', () => ({ PROVIDER_ALPHA_URL: stopped })],
    ['beta with no address', 'quote from beta', () => ({ PROVIDER_BETA_URL: 'http://provider-beta.invalid:8080' })],
    ['vault stopped', 'mandate', () => ({ VAULT_URL: stopped })],
  ];
  for (const [name, stage, env] of runs) {
    const out = await attempt(() => undefined, env);
    assert.equal(out.code, 1, `${name}: exit ${out.code}\n${out.stdout}${out.stderr}`);
    const line = lastLine(out.stdout);
    assert.equal(line.failedStage, stage, name);
    assert.match(String(line.error), /fetch failed/, name);
  }
});

test('no eligible provider: exit 1 naming the stage "choose a provider", with no bank status', async () => {
  const saved = { alpha: readQuotePolicy<Record<string, unknown>>(w.providerDb.alpha)!, beta: readQuotePolicy<Record<string, unknown>>(w.providerDb.beta)! };
  try {
    for (const name of ['alpha', 'beta'] as const) setQuotePolicy(w.providerDb[name], { ...saved[name], fee: '6000000' });
    const out = await attempt(() => undefined);
    assert.equal(out.code, 1, out.stdout + out.stderr);
    assert.deepEqual([lastLine(out.stdout).failedStage, lastLine(out.stdout).outcome], ['choose a provider', 'NO_ELIGIBLE_PROVIDER']);
  } finally {
    for (const name of ['alpha', 'beta'] as const) setQuotePolicy(w.providerDb[name], saved[name]);
  }
});

test('the buyer clock out of range: exit 1 naming the stage "configuration", where clockFromEnv reads it before any store is opened', async () => {
  const now = BigInt(Math.floor(Date.now() / 1000));
  for (const offset of [-now - 100n, MAX_SECONDS - now + 100n]) {
    const out = await attempt(() => undefined, () => ({ TEST_CLOCK_OFFSET_SECONDS: offset.toString() }));
    assert.equal(out.code, 1, `offset ${offset}: ${out.stdout}${out.stderr}`);
    assert.equal(lastLine(out.stdout).failedStage, 'configuration', `offset ${offset}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Records and openings changed in real answers.

const OTHER = `0x${'77'.repeat(32)}`;
type Name = Parameters<typeof parseSigned>[0];
/** `wire` re-signed by `key` with `change` applied to its message. */
function resign(name: Name, wire: unknown, change: Record<string, unknown>, key: `0x${string}`) {
  const m = parseSigned(name, wire).message as Record<string, unknown>;
  return signedToWire(name, signRecord(w.domain, name, { ...m, ...change } as never, key));
}
const edit = (body: string, f: (o: Record<string, any>) => void) => {
  const o = JSON.parse(body) as Record<string, any>;
  f(o);
  return { status: 200, body: JSON.stringify(o) };
};
const at = (upstream: Upstream, method: string, path: RegExp, f: (o: Record<string, any>) => void): Replace => (s, body) =>
  s.upstream === upstream && s.method === method && path.test(s.path) && s.nth === 1 ? edit(body, f) : undefined;

interface CheckCase { stage: string; code: string; subject: string; replace: Replace; nothingAfter: RegExp }
const checkCases: Record<string, CheckCase> = {
  'the allowed-field opening names one field fewer': {
    stage: 'mandate', code: 'OPENING_MISMATCH', subject: 'mandate.allowedFieldsCommit', nothingAfter: /\/quote$/,
    replace: at('vault', 'GET', /\/mandate$/, (o) => { o.allowedFields = o.allowedFields.slice(1); }),
  },
  'the allowed-field opening with another salt': {
    stage: 'mandate', code: 'OPENING_MISMATCH', subject: 'mandate.allowedFieldsCommit', nothingAfter: /\/quote$/,
    replace: at('vault', 'GET', /\/mandate$/, (o) => { o.mandatePolicySalt = OTHER; }),
  },
  'the mandate signed by a key other than the bank': {
    stage: 'mandate', code: 'UNTRUSTED_AUTHORITY', subject: 'mandate', nothingAfter: /\/quote$/,
    replace: at('vault', 'GET', /\/mandate$/, (o) => { o.mandate = resign('Mandate', o.mandate, {}, w.keys.release); }),
  },
  "alpha's answer with no opening": {
    stage: 'quote from alpha', code: 'MALFORMED', subject: 'alpha opening', nothingAfter: /^\/release$/,
    replace: at('alpha', 'POST', /^\/quote$/, (o) => { delete o.opening; }),
  },
  "the chosen quote's opening with another salt (alpha)": {
    stage: 'quote from alpha', code: 'OPENING_MISMATCH', subject: 'alpha.requiredFieldsCommit', nothingAfter: /^\/release$/,
    replace: at('alpha', 'POST', /^\/quote$/, (o) => { o.opening.quoteFieldsSalt = OTHER; }),
  },
  "the losing quote's opening with another salt (beta)": {
    stage: 'quote from beta', code: 'OPENING_MISMATCH', subject: 'beta.requiredFieldsCommit', nothingAfter: /^\/release$/,
    replace: at('beta', 'POST', /^\/quote$/, (o) => { o.opening.quoteFieldsSalt = OTHER; }),
  },
  "the losing quote's opening naming one field fewer (beta)": {
    stage: 'quote from beta', code: 'OPENING_MISMATCH', subject: 'beta.requiredFieldsCommit', nothingAfter: /^\/release$/,
    replace: at('beta', 'POST', /^\/quote$/, (o) => { o.opening.requiredFields = o.opening.requiredFields.slice(1); }),
  },
  "beta's quote re-signed with a required-field count one higher": {
    stage: 'quote from beta', code: 'OPENING_MISMATCH', subject: 'beta.requiredFieldCount', nothingAfter: /^\/release$/,
    replace: at('beta', 'POST', /^\/quote$/, (o) => { o.quote = resign('QuoteEnvelope', o.quote, { requiredFieldCount: o.quote.message.requiredFieldCount + 1 }, w.keys.beta); }),
  },
  "beta's quote re-signed for another mandate": {
    stage: 'quote from beta', code: 'LINK_MISMATCH', subject: 'beta.mandateHash', nothingAfter: /^\/release$/,
    replace: at('beta', 'POST', /^\/quote$/, (o) => { o.quote = resign('QuoteEnvelope', o.quote, { mandateHash: OTHER }, w.keys.beta); }),
  },
  "alpha's quote signed by beta's key": {
    stage: 'quote from alpha', code: 'UNTRUSTED_AUTHORITY', subject: 'alpha', nothingAfter: /^\/release$/,
    replace: at('alpha', 'POST', /^\/quote$/, (o) => { o.quote = resign('QuoteEnvelope', o.quote, {}, w.keys.beta); }),
  },
  'the release answer without its acknowledgement': {
    stage: 'release', code: 'MALFORMED', subject: 'deliveryAck', nothingAfter: /^\/verify$/,
    replace: at('vault', 'POST', /^\/release$/, (o) => { delete o.ack; }),
  },
  "the acknowledgement signed by beta's key": {
    stage: 'release', code: 'UNTRUSTED_AUTHORITY', subject: 'deliveryAck', nothingAfter: /^\/verify$/,
    replace: at('vault', 'POST', /^\/release$/, (o) => { o.ack = resign('DeliveryAck', o.ack, {}, w.keys.beta); }),
  },
  'another acknowledgement signed by alpha, not the one the receipt names': {
    stage: 'release', code: 'LINK_MISMATCH', subject: 'receipt.deliveryAckHash', nothingAfter: /^\/verify$/,
    replace: at('vault', 'POST', /^\/release$/, (o) => { o.ack = resign('DeliveryAck', o.ack, { ackedAt: BigInt(o.ack.message.ackedAt) + 1n }, w.keys.alpha); }),
  },
  'an acknowledgement for another record': {
    stage: 'release', code: 'LINK_MISMATCH', subject: 'deliveryAck.recordCommitment', nothingAfter: /^\/verify$/,
    replace: at('vault', 'POST', /^\/release$/, (o) => { o.ack = resign('DeliveryAck', o.ack, { recordCommitment: OTHER }, w.keys.alpha); }),
  },
  'a receipt re-signed for other released fields': {
    stage: 'release', code: 'LINK_MISMATCH', subject: 'receipt.releasedFieldsCommit', nothingAfter: /^\/verify$/,
    replace: at('vault', 'POST', /^\/release$/, (o) => { o.receipt = resign('ReleaseReceipt', o.receipt, { releasedFieldsCommit: OTHER }, w.keys.release); }),
  },
  'a receipt signed by the bank key': {
    stage: 'release', code: 'UNTRUSTED_AUTHORITY', subject: 'releaseReceipt', nothingAfter: /^\/verify$/,
    replace: at('vault', 'POST', /^\/release$/, (o) => { o.receipt = resign('ReleaseReceipt', o.receipt, {}, w.keys.bank); }),
  },
  'the result opening with another salt': {
    stage: 'verify', code: 'OPENING_MISMATCH', subject: 'result.outcomeCommit', nothingAfter: /\/result$/,
    replace: at('alpha', 'POST', /^\/verify$/, (o) => { o.opening.resultOutcomeSalt = OTHER; }),
  },
  "the result signed by beta's key": {
    stage: 'verify', code: 'UNTRUSTED_AUTHORITY', subject: 'result', nothingAfter: /\/result$/,
    replace: at('alpha', 'POST', /^\/verify$/, (o) => { o.result = resign('VerificationResult', o.result, {}, w.keys.beta); }),
  },
  'a result re-signed as not completed': {
    stage: 'verify', code: 'CHECK_INCOMPLETE', subject: 'result.checkCompleted', nothingAfter: /\/result$/,
    replace: at('alpha', 'POST', /^\/verify$/, (o) => { o.result = resign('VerificationResult', o.result, { checkCompleted: false }, w.keys.alpha); }),
  },
  'a result re-signed paying another address': {
    stage: 'verify', code: 'RECIPIENT_MISMATCH', subject: 'result.payoutRecipient', nothingAfter: /\/result$/,
    replace: at('alpha', 'POST', /^\/verify$/, (o) => { o.result = resign('VerificationResult', o.result, { payoutRecipient: '0x0000000000000000000000000000000000000009' }, w.keys.alpha); }),
  },
};

for (const [name, c] of Object.entries(checkCases)) {
  test(`${name}: exit 1 naming the stage "${c.stage}" with ${c.code} ${c.subject}, and nothing sent after it`, async () => {
    const seen: Seen[] = [];
    const out = await attempt(c.replace, () => ({}), seen);
    assert.equal(out.code, 1, `${name}: exit ${out.code}\n${out.stdout}${out.stderr}`);
    const line = lastLine(out.stdout);
    assert.deepEqual([line.failedStage, line.code, line.subject], [c.stage, c.code, c.subject], out.stdout);
    assert.deepEqual(seen.filter((s) => c.nothingAfter.test(s.path)), [], 'a request was sent after the failed stage');
  });
}
