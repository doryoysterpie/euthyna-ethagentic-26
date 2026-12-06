// Every integer the services sign or store is checked against its type's interval, lower bound
// included, before it is saved or signed. Times: a clock read outside 0..2^63 - 1 (the overlap of
// uint64 and a SQLite INTEGER) is refused on every route that reads the clock, with 503
// CLOCK_OUT_OF_RANGE and no change to any column of any row of any store, except that a refused
// outbound request leaves its log row REFUSED with sent_at -1. No clock is read after a request
// leaves, so a clock that leaves the range while a provider answers is never read. Bank policy: maxFee must
// fit uint256 and mandateTtlSeconds must be a positive safe integer; a refused update keeps the
// previous policy file. Each case runs through the real HTTP routes or the real bankctl process.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { deliveryId as deliveryIdOf, invoiceFields, recordTypes, type DeliveryAck, type RecordName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { MAX_SECONDS, manualClock } from '../src/clock.ts';
import { allLeaves } from '../src/records/leaves.ts';
import { checkIntegerFields, digestOf, IntegerRangeError, messageToWire, parseSigned, signedToWire, signRecord, WireError } from '../src/records/wire.ts';
import { createOrder, parseBankPolicy, parseInvoice, readOrder } from '../src/vault/orders.ts';
import { ALLOWED, fixture, startWorld, storeChange } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let stub: Server;
let stubUrl: string;
let stubAnswer: (body: Record<string, unknown>) => { status: number; body: string } = () => ({ status: 500, body: '{}' });

before(async () => {
  w = await startWorld();
  stub = createServer((req, res) => {
    let text = '';
    req.on('data', (d) => (text += d));
    req.on('end', () => {
      const a = stubAnswer(text === '' ? {} : (JSON.parse(text) as Record<string, unknown>));
      res.writeHead(a.status, { 'content-type': 'application/json' }).end(a.body);
    });
  });
  stubUrl = await new Promise<string>((ok) => stub.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(stub.address() as AddressInfo).port}`)));
});
after(() => {
  stub.close();
  w.close();
});

const OUT_OF_RANGE = [-10n, -1n, MAX_SECONDS + 1n];
const V = (path: string) => `${w.urls.vault}${path}`;
const B = (path: string) => `${w.urls.beta}${path}`;
const setClock = (t: bigint) => w.clock.advance(t - w.clock.nowSeconds());

/** Runs `send` with the clock at `t`, then puts the clock back where it was. */
async function at<T>(t: bigint, send: () => Promise<T>): Promise<T> {
  const saved = w.clock.nowSeconds();
  setClock(t);
  try {
    return await send();
  } finally {
    setClock(saved);
  }
}

/** Sends with the clock at each out-of-range time: 503 CLOCK_OUT_OF_RANGE and no change to any store. */
async function assertClockRefused(
  label: string,
  send: () => Promise<{ status: number; text: string }>,
  expected: (before: Record<string, string[]>) => Record<string, string[]> = () => ({}),
) {
  for (const t of OUT_OF_RANGE) {
    const before = w.snapshot();
    const r = await at(t, send);
    assert.deepEqual({ status: r.status, body: JSON.parse(r.text) }, { status: 503, body: { code: 'CLOCK_OUT_OF_RANGE' } }, `${label} at ${t}`);
    assert.deepEqual(storeChange(before, w.snapshot()), expected(before), `${label} at ${t}: storage changed other than as stated`);
  }
}

/** The outbound sequence value in a snapshot. */
function outboundSeq(snap: Record<string, string[]>): bigint {
  const row = (snap['vault.sqlite_sequence'] ?? []).map((r) => JSON.parse(r) as { name: string; seq: string }).find((r) => r.name === 'outbound_requests');
  return row === undefined ? 0n : BigInt(row.seq);
}

function releaseBody(o: Awaited<ReturnType<World['freshOrder']>>) {
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  return {
    acceptance,
    request,
    body: w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
  };
}

/** Routes beta's signer to the stub until the returned function is called. */
function viaStub(answer: typeof stubAnswer): () => void {
  const signer = w.pinned.providers.beta.signer.toLowerCase();
  const { base_url: saved } = w.vaultDb.prepare('SELECT base_url FROM routes WHERE provider_signer = ?').get(signer) as { base_url: string };
  w.vaultDb.prepare('UPDATE routes SET base_url = ? WHERE provider_signer = ?').run(stubUrl, signer);
  stubAnswer = answer;
  return () => {
    w.vaultDb.prepare('UPDATE routes SET base_url = ? WHERE provider_signer = ?').run(saved, signer);
    stubAnswer = () => ({ status: 500, body: '{}' });
  };
}

// Every integer field of every signed record type, read from recordTypes: its least and greatest
// values are signed and parsed from the wire; the value one below and one above are refused by the
// signing check and by the wire parser. Types of up to 48 bits are numbers, wider ones bigints.
// Every uint64 field is a time, so its greatest value is MAX_SECONDS, not 2^64 - 1.
const integerFields = (Object.keys(recordTypes) as RecordName[]).flatMap((record) =>
  (recordTypes[record] as unknown as Array<{ name: string; type: string }>)
    .filter((f) => /^u?int[0-9]+$/.test(f.type))
    .map((f) => ({ record, name: f.name, type: f.type, bits: Number(f.type.replace(/^u?int/, '')), signed: f.type.startsWith('int') })),
);

function zeroMessage(record: RecordName): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of recordTypes[record] as unknown as Array<{ name: string; type: string }>) {
    if (f.type === 'address') out[f.name] = '0x0000000000000000000000000000000000000001';
    else if (f.type === 'bytes32') out[f.name] = `0x${'11'.repeat(32)}`;
    else if (f.type === 'bool') out[f.name] = true;
    else if (/^u?int([0-9]+)$/.test(f.type)) out[f.name] = Number(f.type.replace(/^u?int/, '')) <= 48 ? 0 : 0n;
    else throw new Error(`no zero value for ${f.type}`);
  }
  return out;
}

test('the integer fields read from recordTypes include QuoteEnvelope.requiredFieldCount and every uint64 time', () => {
  const names = integerFields.map((f) => `${f.record}.${f.name}:${f.type}`);
  for (const expected of ['QuoteEnvelope.requiredFieldCount:uint8', 'Mandate.expiry:uint64', 'ReleaseReceipt.releasedAt:uint64', 'VerificationResult.invoicedFee:uint256']) {
    assert.ok(names.includes(expected), `${expected} missing from ${names.join(', ')}`);
  }
  assert.equal(integerFields.filter((f) => f.signed).length, 0, 'a signed integer type would need its own bounds');
  const notTimes = integerFields.filter((f) => f.type === 'uint64' && !/(At|Expiry|^expiry)$/.test(f.name));
  assert.deepEqual(notTimes, [], 'a uint64 field that is not a time would need its own bound');
});

for (const f of integerFields) {
  test(`${f.record}.${f.name} (${f.type}): both endpoints sign and parse; one below and one above are refused by the signing check and the wire parser`, () => {
    const lo = f.signed ? -(1n << BigInt(f.bits - 1)) : 0n;
    const hi = f.signed ? (1n << BigInt(f.bits - 1)) - 1n : f.type === 'uint64' ? MAX_SECONDS : (1n << BigInt(f.bits)) - 1n;
    const asValue = (v: bigint) => (f.bits <= 48 ? Number(v) : v);
    const message = (v: bigint) => ({ ...zeroMessage(f.record), [f.name]: asValue(v) }) as never;
    for (const v of [lo, hi]) {
      const signed = signRecord(w.domain, f.record, message(v), w.keys.beta);
      const wire = signedToWire(f.record, signed);
      assert.deepEqual(parseSigned(f.record, JSON.parse(JSON.stringify(wire))).message, signed.message, `${v}`);
    }
    for (const v of [lo - 1n, hi + 1n]) {
      assert.throws(() => checkIntegerFields(f.record, message(v)), IntegerRangeError, `${v}`);
      assert.throws(() => signRecord(w.domain, f.record, message(v), w.keys.beta), IntegerRangeError, `${v}`);
      const wire = { message: { ...messageToWire(f.record, zeroMessage(f.record) as never), [f.name]: f.bits <= 48 ? Number(v) : v.toString() }, signature: `0x${'11'.repeat(65)}` };
      assert.throws(() => parseSigned(f.record, wire), WireError, `${v}`);
    }
  });
}

test('POST /quote with the clock out of range: 503 CLOCK_OUT_OF_RANGE, nothing stored', async () => {
  const { orderId } = w.newOrder();
  const { wire } = await w.fetchMandate(orderId);
  await assertClockRefused('/quote', () => w.call(`${w.urls.alpha}/quote`, 'POST', { mandate: wire }));
});

test('POST /deliver with the clock out of range: 503 CLOCK_OUT_OF_RANGE, nothing stored', async () => {
  const o = await w.freshOrder();
  const { acceptance, request } = releaseBody(o);
  const order = readOrder(w.vaultDb, o.orderId)!;
  const body = {
    mandate: signedToWire('Mandate', o.mandate),
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)),
    leaves: allLeaves(o.orderId, order.invoice, order.salts),
    fields: ALLOWED.map((name) => ({ index: (invoiceFields as readonly string[]).indexOf(name), name, value: order.invoice[name], fieldValueSalt: order.salts[name] })),
  };
  await assertClockRefused('/deliver', () => w.call(B('/deliver'), 'POST', body));
  const ok = await w.call(B('/deliver'), 'POST', body);
  assert.equal(ok.status, 200, `control: in range, /deliver acknowledges: ${ok.text}`);
});

test('POST /verify with the clock out of range: 503 CLOCK_OUT_OF_RANGE, nothing stored', async () => {
  const o = await w.freshOrder();
  const r = await w.call(V('/release'), 'POST', releaseBody(o).body);
  assert.equal(r.status, 200, r.text);
  const receipt = JSON.parse(r.text).receipt;
  await assertClockRefused('/verify', () => w.call(B('/verify'), 'POST', { receipt }));
});

test('POST /release with the clock out of range at the reservation: 503 CLOCK_OUT_OF_RANGE, nothing stored or sent', async () => {
  const o = await w.freshOrder();
  const { body } = releaseBody(o);
  const sent = w.transported.length;
  await assertClockRefused('/release', () => w.call(V('/release'), 'POST', body));
  assert.equal(w.transported.length, sent, 'a request left the release service');
});

test('POST /release retry with the clock out of range at the acknowledgement lookup: 503 CLOCK_OUT_OF_RANGE, one REFUSED lookup row, nothing else stored, nothing sent', async () => {
  const o = await w.freshOrder();
  const { body, request } = releaseBody(o);
  const restore = viaStub(() => ({ status: 500, body: '{}' }));
  try {
    const first = await w.call(V('/release'), 'POST', body);
    assert.equal(first.status, 502, first.text);
  } finally {
    restore();
  }
  const sent = w.transported.length;
  const beta = w.pinned.providers.beta.signer.toLowerCase();
  const path = `/deliveries/${deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message))}/ack`;
  await assertClockRefused('/release retry', () => w.call(V('/release'), 'POST', body), (before) => {
    const seq = outboundSeq(before);
    return {
      'vault.outbound_requests': [`+ ${JSON.stringify({ id: `${seq + 1n}`, provider_signer: beta, method: 'GET', path, body_bytes: '0', sent_at: '-1', state: 'REFUSED' })}`],
      'vault.sqlite_sequence': [`+ {"name":"outbound_requests","seq":"${seq + 1n}"}`, `- {"name":"outbound_requests","seq":"${seq}"}`],
    };
  });
  assert.equal(w.transported.length, sent, 'a request left the release service');
});

test('POST /release with the clock moved out of range while the provider answers: the clock is not read again; 200, the receipt carries the time read before the send', async () => {
  for (const t of OUT_OF_RANGE) {
    const o = await w.freshOrder();
    const { body } = releaseBody(o);
    const saved = w.clock.nowSeconds();
    // The stub signs an honest acknowledgement at the current time, then moves the clock out of range.
    const restore = viaStub((deliver) => {
      const mandate = parseSigned('Mandate', deliver.mandate).message;
      const request = parseSigned('ReleaseRequest', deliver.releaseRequest).message;
      const ack: DeliveryAck = {
        orderId: mandate.orderId,
        deliveryId: deliver.deliveryId as Hex,
        releaseRequestHash: digestOf(w.domain, 'ReleaseRequest', request),
        releasedFieldsCommit: request.requestedFieldsCommit,
        recordCommitment: mandate.recordCommitment,
        ackedAt: w.clock.nowSeconds(),
      };
      setClock(t);
      return { status: 200, body: JSON.stringify(signedToWire('DeliveryAck', signRecord(w.domain, 'DeliveryAck', ack, w.keys.beta))) };
    });
    const seqBefore = outboundSeq(w.snapshot());
    let r;
    try {
      r = await w.call(V('/release'), 'POST', body);
    } finally {
      restore();
      setClock(saved);
    }
    assert.equal(r.status, 200, `receipt at ${t}: ${r.text}`);
    assert.equal(JSON.parse(r.text).receipt.message.releasedAt, `${saved}`, `receipt at ${t}`);
    const row = w.vaultDb.prepare('SELECT state FROM reservations WHERE order_id = ?').get(o.orderId);
    assert.deepEqual({ ...row }, { state: 'DELIVERED' }, `receipt at ${t}`);
    const sends = w.vaultDb.prepare('SELECT method, path, sent_at, state FROM outbound_requests WHERE id > ? ORDER BY id');
    sends.setReadBigInts(true);
    assert.deepEqual(sends.all(seqBefore).map((x) => ({ ...x })), [{ method: 'POST', path: '/deliver', sent_at: saved, state: 'DISPATCHED' }], `receipt at ${t}`);
  }
});

test('POST /orders/{orderId}/result with the clock out of range: 503 CLOCK_OUT_OF_RANGE, no status recorded', async () => {
  const o = await w.freshOrder();
  const r = await w.call(V('/release'), 'POST', releaseBody(o).body);
  assert.equal(r.status, 200, r.text);
  const v = await w.call(B('/verify'), 'POST', { receipt: JSON.parse(r.text).receipt });
  assert.equal(v.status, 200, v.text);
  await assertClockRefused('/result', () => w.call(V(`/orders/${o.orderId}/result`), 'POST', JSON.parse(v.text)));
  const ok = await w.call(V(`/orders/${o.orderId}/result`), 'POST', JSON.parse(v.text));
  assert.equal(ok.status, 200, `control: in range, the status is recorded: ${ok.text}`);
});

test('createOrder with the clock at -10, -1 or 2^63 throws and stores nothing; at 0 and at 2^63 - 1 less the TTL it signs a Mandate', () => {
  const policy = parseBankPolicy({ allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: Number.MAX_SAFE_INTEGER });
  const create = (t: bigint) =>
    createOrder({ db: w.vaultDb, clock: manualClock(t), domain: w.domain, buyerAgent: w.pinned.buyerAgent, bankKey: w.keys.bank }, policy, parseInvoice(fixture.invoice));
  for (const t of OUT_OF_RANGE) {
    const before = w.snapshot();
    assert.throws(() => create(t), Error, `clock ${t}`);
    assert.deepEqual(storeChange(before, w.snapshot()), {}, `clock ${t}: storage changed`);
  }
  for (const t of [0n, MAX_SECONDS - BigInt(Number.MAX_SAFE_INTEGER)]) {
    const { orderId } = create(t);
    const m = readOrder(w.vaultDb, orderId)!.mandate.message;
    assert.deepEqual([m.issuedAt, m.expiry], [t, t + BigInt(Number.MAX_SAFE_INTEGER)], `clock ${t}`);
  }
});

// bankctl as the container runs it: set-policy validates and writes the policy file; create-order
// reads it and stores an order.
const bankctl = resolve(import.meta.dirname, '..', 'src', 'vault', 'bankctl.ts');
function bankEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'bankctl-'));
  mkdirSync(join(dir, 'vault'));
  writeFileSync(join(dir, 'addresses.json'), JSON.stringify(w.pinned));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATA_DIR: dir,
    BANK_POLICY_FILE: join(dir, 'vault', 'bank-policy.json'),
    ADDRESSES_FILE: join(dir, 'addresses.json'),
    BANK_AUTHORITY_PRIVATE_KEY: w.keys.bank,
    RECORD_CHAIN_ID: String(w.domain.chainId),
    RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
  };
  delete env.TEST_CLOCK_OFFSET_SECONDS;
  return { dir, env };
}
const runBankctl = (env: NodeJS.ProcessEnv, command: string, input: unknown) =>
  spawnSync(process.execPath, [bankctl, command], { input: JSON.stringify(input), encoding: 'utf8', env });

test('bankctl set-policy refuses maxFee 2^256 and mandateTtlSeconds 0, 2^53 and 2^64 and keeps the previous file; it accepts 2^256 - 1, 1 and 2^53 - 1', () => {
  const { env } = bankEnv();
  const policy = (maxFee: string, mandateTtlSeconds: unknown) => ({ allowedFields: ALLOWED, maxFee, mandateTtlSeconds });
  const MAX_UINT256 = (1n << 256n) - 1n;
  const first = runBankctl(env, 'set-policy', policy('5000000', 3600));
  assert.equal(first.status, 0, first.stderr);
  const file = () => readFileSync(env.BANK_POLICY_FILE!, 'utf8');
  const refused: Array<[string, unknown]> = [
    ['maxFee 2^256', policy((MAX_UINT256 + 1n).toString(), 3600)],
    ['mandateTtlSeconds 0', policy('1', 0)],
    ['mandateTtlSeconds 2^53', policy('1', 2 ** 53)],
    ['mandateTtlSeconds 2^64', policy('1', 2 ** 64)],
  ];
  for (const [name, raw] of refused) {
    const previous = file();
    const r = runBankctl(env, 'set-policy', raw);
    assert.equal(r.status, 1, `${name}: ${r.stdout}`);
    assert.equal(file(), previous, `${name}: the policy file changed`);
  }
  const accepted: Array<[string, unknown]> = [
    ['maxFee 2^256 - 1', policy(MAX_UINT256.toString(), 3600)],
    ['mandateTtlSeconds 1', policy('1', 1)],
    ['mandateTtlSeconds 2^53 - 1', policy('1', Number.MAX_SAFE_INTEGER)],
  ];
  for (const [name, raw] of accepted) {
    const r = runBankctl(env, 'set-policy', raw);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const created = runBankctl(env, 'create-order', fixture.invoice);
    assert.equal(created.status, 0, `${name}: create-order: ${created.stderr}`);
  }
});

test('bankctl create-order with the test clock offset past either bound exits 1 with a fixed message, before the vault store is created', () => {
  const { dir, env } = bankEnv();
  assert.equal(runBankctl(env, 'set-policy', { allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 }).status, 0);
  // Offsets that put every clock reading from 1 to 2^62 - 1 seconds outside 0..2^63 - 1, so the time
  // the child process takes to start never matters. 2^63 is the audited value.
  for (const offset of [-(1n << 62n), MAX_SECONDS, 1n << 63n]) {
    const r = runBankctl({ ...env, TEST_CLOCK_OFFSET_SECONDS: offset.toString() }, 'create-order', fixture.invoice);
    assert.equal(r.status, 1, `offset ${offset}: ${r.stdout}`);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'bankctl: the clock reads a time outside 0..2^63 - 1\n', `offset ${offset}`);
    assert.deepEqual(readdirSync(join(dir, 'vault')).filter((f) => f.startsWith('vault.sqlite')), [], `offset ${offset}: the vault store was created`);
  }
});
