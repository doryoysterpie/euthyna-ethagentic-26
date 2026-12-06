// A quote policy is accepted only if its required fields include every input of the provider's
// check (vendor_id and payee_account_ref). Every one of the 511 non-empty field sets is tried;
// every accepted set is then quoted, delivered and verified, and verification completes. A stored
// policy that lacks an input is refused at /quote and no quote is saved.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deliveryId as deliveryIdOf, invoiceFields, type FieldName, type ReleaseReceipt } from '@euthyna/shared';
import { allLeaves } from '../src/records/leaves.ts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { CHECK_INPUTS, handleDeliver, handleQuote, handleVerify, parseQuotePolicy, setQuotePolicy, type ProviderServiceDeps } from '../src/provider/service.ts';
import { writeQuotePolicy } from '../src/provider/store.ts';
import { StoredRecordError } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const NEEDED = ['vendor_id', 'payee_account_ref'];
const subsets = (): FieldName[][] =>
  Array.from({ length: (1 << invoiceFields.length) - 1 }, (_, i) => invoiceFields.filter((_, b) => ((i + 1) >> b) & 1) as FieldName[]);
const policy = (requiredFields: readonly string[]) => ({ fee: '4000000', requiredFields, quoteTtlSeconds: 600 });
const betaDeps = (): ProviderServiceDeps => ({
  db: w.providerDb.beta, clock: w.clock, domain: w.domain, pinned: w.pinned, identity: w.pinned.providers.beta, signerKey: w.keys.beta,
});

test('the check inputs are vendor_id and payee_account_ref', () => {
  assert.deepEqual([...CHECK_INPUTS].sort(), [...NEEDED].sort());
});

test('of the 511 non-empty field sets, a policy is accepted exactly when it holds both check inputs; the others are refused with their message', () => {
  let accepted = 0;
  for (const fields of subsets()) {
    const complete = NEEDED.every((n) => fields.includes(n as FieldName));
    if (complete) {
      assert.deepEqual([...parseQuotePolicy(policy(fields)).requiredFields].sort(), [...fields].sort());
      accepted++;
    } else {
      assert.throws(() => parseQuotePolicy(policy(fields)), (e: unknown) => e instanceof Error && e.message === 'policy.requiredFields must include every check input: vendor_id, payee_account_ref', fields.join());
    }
  }
  assert.equal(accepted, 1 << (invoiceFields.length - 2));
});

test('every accepted policy is quoted, delivered and verified to completion', async () => {
  const accepted = subsets().filter((f) => {
    try {
      parseQuotePolicy(policy(f));
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(accepted.length > 0);
  for (const fields of accepted) {
    setQuotePolicy(w.providerDb.beta, policy(fields));
    const o = await w.freshOrder();
    const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
    const request = w.requestFor(acceptance, o.qb.opening.requiredFields, o.qb.opening.quoteFieldsSalt);
    const order = readOrder(w.vaultDb, o.orderId)!;
    const deliveryId = deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message));
    const delivered = handleDeliver(betaDeps(), {
      mandate: signedToWire('Mandate', o.mandate),
      acceptance: signedToWire('OrderAcceptance', acceptance),
      releaseRequest: signedToWire('ReleaseRequest', request),
      deliveryId,
      leaves: allLeaves(o.orderId, order.invoice, order.salts),
      fields: o.qb.opening.requiredFields.map((name) => ({
        index: (invoiceFields as readonly string[]).indexOf(name), name, value: order.invoice[name], fieldValueSalt: order.salts[name],
      })),
    });
    assert.equal(delivered.status, 200, `${fields.join()}: ${delivered.body}`);
    const ack = parseSigned('DeliveryAck', JSON.parse(delivered.body)).message;
    const receipt: ReleaseReceipt = {
      orderId: o.orderId,
      acceptanceHash: digestOf(w.domain, 'OrderAcceptance', acceptance.message),
      releaseRequestHash: digestOf(w.domain, 'ReleaseRequest', request.message),
      deliveryId,
      deliveryAckHash: digestOf(w.domain, 'DeliveryAck', ack),
      releasedFieldsCommit: ack.releasedFieldsCommit,
      authorizedAt: w.clock.nowSeconds(),
      releasedAt: w.clock.nowSeconds(),
    };
    const verified = handleVerify(betaDeps(), { receipt: signedToWire('ReleaseReceipt', signRecord(w.domain, 'ReleaseReceipt', receipt, w.keys.release)) });
    assert.equal(verified.status, 200, `${fields.join()}: ${verified.body}`);
    assert.equal(parseSigned('VerificationResult', JSON.parse(verified.body).result).message.checkCompleted, true);
  }
});

test('a policy without a check input is never stored; one written into the store by hand is refused at /quote as an invalid stored record, and no quote is saved', async () => {
  const o = await w.freshOrder();
  const db = w.providerDb.beta;
  const quotes = () => Number((db.prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n);
  const stored = () => (db.prepare('SELECT policy_json FROM quote_policy').get() as { policy_json: string }).policy_json;
  const before = { quotes: quotes(), policy: stored() };
  assert.throws(() => writeQuotePolicy(db, policy(['vendor_id'])), { message: 'policy.requiredFields must include every check input: vendor_id, payee_account_ref' });
  assert.equal(stored(), before.policy, 'the store wrote a policy its parser refuses');
  db.prepare('UPDATE quote_policy SET policy_json = ? WHERE id = 1').run(JSON.stringify(policy(['vendor_id'])));
  try {
    assert.throws(() => handleQuote(betaDeps(), { mandate: signedToWire('Mandate', o.mandate) }), StoredRecordError);
    assert.equal(quotes(), before.quotes);
  } finally {
    db.prepare('UPDATE quote_policy SET policy_json = ? WHERE id = 1').run(before.policy);
  }
});
