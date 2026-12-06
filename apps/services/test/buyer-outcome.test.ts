// The order runner reads the buyer's answer through parseBuyerOutcome: a SETTLEABLE answer as the
// buyer writes it passes, and each change to its shape, its winner, its bank status or a record is
// refused, naming the part that failed and never the value.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getAddress, type Hex } from 'viem';
import { runOrder, type BuyerOutcome } from '../src/buyer/flow.ts';
import { OutcomeShapeError, parseBuyerOutcome } from '../src/buyer/outcome.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { openStore } from '../src/store.ts';
import { startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let answer: Record<string, unknown>;
const MARKER = 'SYNTHETIC_MARKER';

before(async () => {
  w = await startWorld();
  const store = openStore(':memory:');
  migrateBuyerStore(store);
  const { orderId } = w.newOrder();
  const out: BuyerOutcome = await runOrder({ domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store }, orderId as Hex);
  answer = JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
  assert.equal(answer.outcome, 'SETTLEABLE');
});
after(() => w?.close());

const changed = (edit: (a: any) => void) => {
  const a = structuredClone(answer) as any;
  edit(a);
  return a;
};

test('a SETTLEABLE answer as the buyer writes it passes', () => {
  assert.deepEqual(parseBuyerOutcome(structuredClone(answer)), answer);
});

/** A checksummed address with the case of its first letter flipped: a mixed case that is not its checksum. */
function badChecksum(value: string): string {
  const c = getAddress(value);
  const i = [...c].findIndex((ch, j) => j > 1 && /[a-fA-F]/.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}

test('an answer whose verifying contract is written all upper case passes, as the strict reader accepts it', () => {
  const upper = changed((a: any) => { a.bundle.domain.verifyingContract = `0x${a.bundle.domain.verifyingContract.slice(2).toUpperCase()}`; });
  const parsed = parseBuyerOutcome(upper);
  assert.equal(parsed.outcome, 'SETTLEABLE');
  // What is returned, and so what AuditBundle.json holds, is the checksummed form.
  const contract = (upper as any).bundle.domain.verifyingContract as string;
  assert.notEqual(contract, getAddress(contract), 'the case is not upper case');
  assert.equal(parsed.outcome === 'SETTLEABLE' && parsed.bundle.domain.verifyingContract, getAddress(contract));
});

for (const [what, edit, part] of [
  ['a bank status outside the fixed set', (a: any) => { a.bankStatus = MARKER; }, 'bankStatus'],
  ['no bank status', (a: any) => { delete a.bankStatus; }, 'outcome'],
  ['the bank status for the other verdict', (a: any) => { a.bankStatus = a.bankStatus === 'CHECK_MATCHED' ? 'HOLD_FOR_MANUAL_CALLBACK' : 'CHECK_MATCHED'; }, 'bankStatus'],
  ['an extra top-level key', (a: any) => { a.note = MARKER; }, 'outcome'],
  ['a winner outside alpha and beta', (a: any) => { a.winner = MARKER; }, 'winner'],
  ['an outcome outside the fixed set', (a: any) => { a.outcome = MARKER; }, 'outcome'],
  ['a record with a malformed signature', (a: any) => { a.bundle.records.result.signature = '0x00'; }, 'bundle.records.result'],
  ['a missing record', (a: any) => { delete a.bundle.records.deliveryAck; }, 'bundle.records'],
  ['a verdict code outside 1 and 2', (a: any) => { a.bundle.openings.result.verdictCode = 3; }, 'bundle.openings.result.verdictCode'],
  ['a salt that is not 32 bytes of hex', (a: any) => { a.bundle.openings.alpha.quoteFieldsSalt = MARKER; }, 'bundle.openings.alpha.quoteFieldsSalt'],
  ['a field name outside the invoice fields', (a: any) => { a.bundle.openings.mandate.allowedNames = [MARKER]; }, 'bundle.openings.mandate.allowedNames'],
  ['another signing domain name', (a: any) => { a.bundle.domain.name = MARKER; }, 'bundle.domain'],
  ['a rationale that is not text', (a: any) => { a.bundle.decisionRationale = 7; }, 'bundle.decisionRationale'],
  ['a verifying contract with a bad mixed-case checksum', (a: any) => { a.bundle.domain.verifyingContract = badChecksum(a.bundle.domain.verifyingContract); }, 'bundle.domain.verifyingContract'],
  ['a verifying contract of zero', (a: any) => { a.bundle.domain.verifyingContract = `0x${'0'.repeat(40)}`; }, 'bundle.domain.verifyingContract'],
  ['a verifying contract that is a marker', (a: any) => { a.bundle.domain.verifyingContract = MARKER; }, 'bundle.domain.verifyingContract'],
  ['an acceptance payout with a bad mixed-case checksum', (a: any) => { a.bundle.records.acceptance.message.payoutRecipient = badChecksum(a.bundle.records.acceptance.message.payoutRecipient); }, 'bundle.records.acceptance'],
  ['a result payout of zero', (a: any) => { a.bundle.records.result.message.payoutRecipient = `0x${'0'.repeat(40)}`; }, 'bundle.records.result'],
] as const) {
  test(`an answer with ${what} is refused at ${part}, without the value`, () => {
    assert.throws(() => parseBuyerOutcome(changed(edit)), (err: unknown) => {
      assert.ok(err instanceof OutcomeShapeError, String(err));
      assert.equal(err.part, part);
      assert.ok(!err.message.includes(MARKER), 'the value was quoted');
      return true;
    });
  });
}
