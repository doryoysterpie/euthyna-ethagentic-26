import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { RecordDomain } from '@euthyna/shared';
import { handleDeliver, handleQuote, type ProviderServiceDeps } from '../src/provider/service.ts';
import { migrateProviderStore } from '../src/provider/store.ts';
import type { Pinned } from '../src/config.ts';
import { openStore } from '../src/store.ts';
import { WireError } from '../src/records/wire.ts';
import { checkRelease, parseReleaseBody } from '../src/vault/release-checks.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const evidence = new URL('../../../packages/verifier/test/fixtures/sepolia/', import.meta.url);
function read(name: string) {
  return JSON.parse(readFileSync(new URL(name, evidence), 'utf8'));
}

function recordedRelease(name: string) {
  const { domain, openings, records } = read(name);
  const manifest = read('manifest.json');
  const provider = (key: 'alpha' | 'beta') => ({
    signer: manifest.providers[key].signer, payout: manifest.providers[key].payoutRecipient,
  });
  const pinned: Pinned = {
    bankAuthority: manifest.bankAuthority, releaseAuthority: manifest.releaseAuthority, buyerAgent: manifest.buyerAgent,
    providers: { alpha: provider('alpha'), beta: provider('beta') },
  };
  const db = openStore(':memory:');
  migrateVaultStore(db);
  seedRoutes(db, Object.entries(pinned.providers).map(([key, p]) => ({
    providerSigner: p.signer, payoutAddress: p.payout, baseUrl: 'http://' + key,
  })));
  const orderId: string = records.mandate.message.orderId;
  const allowed = { names: openings.mandate.allowedNames, mandatePolicySalt: openings.mandate.mandatePolicySalt };
  db.prepare(
    'INSERT INTO mandates (order_id, mandate_hash, mandate_json, allowed_fields, invoice_json, salts_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    orderId.toLowerCase(), records.acceptance.message.mandateHash, JSON.stringify(records.mandate),
    JSON.stringify(allowed), '{}', '{}', 0,
  );
  const selected = records.acceptance.message.payoutRecipient.toLowerCase() === pinned.providers.alpha.payout.toLowerCase()
    ? openings.alpha : openings.beta;
  const body = { mandate: records.mandate, quotes: [records.alpha, records.beta], acceptance: records.acceptance,
    releaseRequest: records.releaseRequest, requestedFields: selected.requiredNames, quoteFieldsSalt: selected.quoteFieldsSalt };
  return { ctx: { db, domain: domain as RecordDomain, pinned }, body, orderId, ack: records.deliveryAck.message };
}

for (const name of ['order1.json', 'order4.json']) {
  test('release verifies the recorded opening and identifiers in ' + name, t => {
    const { ctx, body, orderId, ack } = recordedRelease(name);
    t.after(() => ctx.db.close());
    const result = checkRelease(ctx, body);
    assert.ok(result.ok, 'recorded release was refused');
    assert.ok(result.order.orderId === orderId.toLowerCase(), 'stored order changed');
    assert.ok(result.releaseRequestHash === ack.releaseRequestHash, 'request digest changed');
    assert.ok(result.deliveryId === ack.deliveryId, 'delivery identifier changed');
    assert.ok(result.acceptanceHash === body.releaseRequest.message.acceptanceHash, 'acceptance digest changed');
    assert.deepEqual(result.names, body.requestedFields);
  });
}

test('release checks the buyer in the stored mandate against the pinned buyer', t => {
  const { ctx, body } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  const outcome = checkRelease({ ...ctx, pinned: { ...ctx.pinned, buyerAgent: ctx.pinned.releaseAuthority } }, body);
  assert.ok(!outcome.ok && outcome.code === 'BINDING_MISMATCH', 'different pinned buyer accepted');
});

test('provider quote and delivery require the pinned buyer before writing a record', t => {
  const { ctx, body, ack } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  const providerDb = openStore(':memory:');
  t.after(() => providerDb.close());
  migrateProviderStore(providerDb);
  const dependencies = (pinned: Pinned): ProviderServiceDeps => ({
    db: providerDb, domain: ctx.domain, clock: { nowSeconds: () => 0n },
    identity: ctx.pinned.providers.beta, pinned,
    get signerKey(): never { throw new Error('unexpected signing'); },
  });
  const deps = dependencies(ctx.pinned);
  const wrong = { ...ctx.pinned, buyerAgent: ctx.pinned.releaseAuthority };
  const delivery = {
    ...body, deliveryId: ack.deliveryId, leaves: Array(9).fill(ack.releaseRequestHash),
    fields: [{ index: 0, name: body.requestedFields[0], value: '', fieldValueSalt: body.quoteFieldsSalt }],
  };
  assert.deepEqual(JSON.parse(handleQuote(deps, body).body), { code: 'NO_QUOTE_POLICY' });
  assert.deepEqual(JSON.parse(handleDeliver(deps, delivery).body), { code: 'NOT_OUR_QUOTE' });
  const other = dependencies(wrong);
  const responses = [handleQuote(other, body), handleDeliver(other, delivery)];
  assert.deepEqual(responses.map(r => [r.status, JSON.parse(r.body).code]), [
    [403, 'BINDING_MISMATCH'], [403, 'BINDING_MISMATCH'],
  ], 'provider accepted a different pinned buyer');
  assert.equal(providerDb.prepare('SELECT COUNT(*) AS count FROM deliveries').get()?.count, 0);
  assert.equal(providerDb.prepare('SELECT COUNT(*) AS count FROM quotes').get()?.count, 0);
});

test('release parsing identifies the malformed input before record validation', t => {
  const { ctx, body } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  const samples: [unknown, string][] = [
    [null, 'body must be an object'], [false, 'body must be an object'],
    [{ ...body, quotes: {} }, 'quotes must be a non-empty list'], [{ ...body, quotes: [] }, 'quotes must be a non-empty list'],
    [{ ...body, requestedFields: 'vendor_id' }, 'requestedFields must be a list of strings'],
    [{ ...body, requestedFields: ['vendor_id', 1] }, 'requestedFields must be a list of strings'],
  ];
  for (const salt of [undefined, {}, [body.quoteFieldsSalt], 'x' + body.quoteFieldsSalt, body.quoteFieldsSalt + 'x']) {
    samples.push([{ ...body, quoteFieldsSalt: salt }, 'quoteFieldsSalt must be bytes32']);
  }
  for (const [input, text] of samples) {
    assert.throws(() => parseReleaseBody(input), e => e instanceof WireError && e.message === text, text);
    const refusal = checkRelease(ctx, input);
    assert.ok(!refusal.ok && refusal.status === 400 && refusal.code === 'MALFORMED_REQUEST', 'malformed request accepted');
  }
});

test('release verifies each record signature, including both quotes', t => {
  const { ctx, body } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  const other = read('order4.json').records;
  const inputs = [
    { ...body, mandate: { ...body.mandate, signature: other.mandate.signature } },
    { ...body, acceptance: { ...body.acceptance, signature: other.acceptance.signature } },
    { ...body, releaseRequest: { ...body.releaseRequest, signature: other.releaseRequest.signature } },
    ...[0, 1].map(i => ({ ...body, quotes: body.quotes.map((q, n) =>
      n === i ? { ...q, signature: other[n === 0 ? 'alpha' : 'beta'].signature } : q) })),
  ];
  for (const input of inputs) {
    const result = checkRelease(ctx, input);
    assert.ok(!result.ok && result.status === 401 && result.code === 'BAD_SIGNATURE', 'record signature accepted');
  }
});

test('release requires the stored mandate and its digest', t => {
  const { ctx, body, orderId } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  ctx.db.prepare('UPDATE mandates SET mandate_hash = ? WHERE order_id = ?').run('mismatch', orderId);
  const changed = checkRelease(ctx, body);
  assert.ok(!changed.ok && changed.code === 'UNKNOWN_MANDATE', 'different stored digest accepted');
  ctx.db.prepare('DELETE FROM mandates WHERE order_id = ?').run(orderId);
  const missing = checkRelease(ctx, body);
  assert.ok(!missing.ok && missing.code === 'UNKNOWN_MANDATE', 'missing mandate accepted');
});

test('release binds the pinned signer set, selected quotes and signed request', t => {
  const { ctx, body } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  const other = read('order4.json').records;
  const pins = { ...ctx.pinned, providers: { ...ctx.pinned.providers, alpha: ctx.pinned.providers.beta } };
  const inputs = [
    checkRelease({ ...ctx, pinned: pins }, body),
    checkRelease(ctx, { ...body, quotes: [body.quotes[0], other.beta] }),
    checkRelease(ctx, { ...body, quotes: [other.alpha, body.quotes[1]] }),
    checkRelease(ctx, { ...body, releaseRequest: other.releaseRequest }),
  ];
  for (const result of inputs) {
    assert.ok(!result.ok && result.status === 403 && result.code === 'BINDING_MISMATCH', 'different signed binding accepted');
  }
});

test('release checks the field opening, the stored allowlist and the payment route', t => {
  const { ctx, body, orderId } = recordedRelease('order1.json');
  t.after(() => ctx.db.close());
  const bad = [
    { ...body, quoteFieldsSalt: read('order4.json').openings.alpha.quoteFieldsSalt },
    { ...body, requestedFields: [...body.requestedFields, body.requestedFields[0]] },
    { ...body, requestedFields: [...body.requestedFields, 'unknown'] },
  ];
  for (const input of bad) {
    const r = checkRelease(ctx, input);
    assert.ok(!r.ok && r.code === 'OPENING_MISMATCH', 'mismatched opening accepted');
  }
  const stored = read('order1.json').openings.mandate;
  const update = ctx.db.prepare('UPDATE mandates SET allowed_fields = ? WHERE order_id = ?');
  update.run(JSON.stringify({ names: [body.requestedFields[0]], mandatePolicySalt: stored.mandatePolicySalt }), orderId);
  const denied = checkRelease(ctx, body);
  assert.ok(!denied.ok && denied.code === 'FIELD_NOT_PERMITTED', 'unpermitted field accepted');
  update.run(JSON.stringify({ names: stored.allowedNames, mandatePolicySalt: stored.mandatePolicySalt }), orderId);
  ctx.db.exec('DELETE FROM routes');
  const unrouted = checkRelease(ctx, body);
  assert.ok(!unrouted.ok && unrouted.code === 'RECIPIENT_MISMATCH', 'missing payment route accepted');
});
