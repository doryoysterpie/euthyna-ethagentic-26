import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleDeliver, handleQuote, type ProviderServiceDeps } from '../src/provider/service.ts';
import { migrateProviderStore } from '../src/provider/store.ts';
import type { Pinned } from '../src/config.ts';
import { openStore } from '../src/store.ts';
import { WireError } from '../src/records/wire.ts';
import { checkRelease, parseReleaseBody } from '../src/vault/release-checks.ts';
import { recordedRelease, readPublicEvidence } from './recorded-release.ts';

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
  for (const result of responses) {
    assert.ok(result.status === 403 && result.body === JSON.stringify({ code: 'BINDING_MISMATCH' }),
      'different pinned buyer must return only its refusal code');
  }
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
  const other = readPublicEvidence('order4.json').records;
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
  const other = readPublicEvidence('order4.json').records;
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
    { ...body, quoteFieldsSalt: readPublicEvidence('order4.json').openings.alpha.quoteFieldsSalt },
    { ...body, requestedFields: [...body.requestedFields, body.requestedFields[0]] },
    { ...body, requestedFields: [...body.requestedFields, 'unknown'] },
  ];
  for (const input of bad) {
    const r = checkRelease(ctx, input);
    assert.ok(!r.ok && r.code === 'OPENING_MISMATCH', 'mismatched opening accepted');
  }
  const stored = readPublicEvidence('order1.json').openings.mandate;
  const update = ctx.db.prepare('UPDATE mandates SET allowed_fields = ? WHERE order_id = ?');
  update.run(JSON.stringify({ names: [body.requestedFields[0]], mandatePolicySalt: stored.mandatePolicySalt }), orderId);
  const denied = checkRelease(ctx, body);
  assert.ok(!denied.ok && denied.code === 'FIELD_NOT_PERMITTED', 'unpermitted field accepted');
  update.run(JSON.stringify({ names: stored.allowedNames, mandatePolicySalt: stored.mandatePolicySalt }), orderId);
  ctx.db.exec('DELETE FROM routes');
  const unrouted = checkRelease(ctx, body);
  assert.ok(!unrouted.ok && unrouted.code === 'RECIPIENT_MISMATCH', 'missing payment route accepted');
});
