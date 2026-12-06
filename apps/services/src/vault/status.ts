import { MATCH, MISMATCH, outcomeCommit, strictAddress } from '@euthyna/shared';
import type { Hex } from 'viem';
import { ClockOutOfRange, readClock } from '../clock.ts';
import { digestOf, parseSigned, signedBy } from '../records/wire.ts';
import { writeTransaction } from '../store.ts';
import type { HttpResult, ReleaseDeps } from './release.ts';
import { readReservation } from './reservations.ts';
import { lookupRoute } from './routes.ts';

// POST /orders/{orderId}/result: the buyer forwards the provider's VerificationResult and its
// verdict opening. The release service verifies both against the order's stored receipt and
// reservation, making each check that packages/verifier/src/local.ts makes on the result, and
// records the bank-side payables status once: HOLD_FOR_MANUAL_CALLBACK on MISMATCH.

export const STATUS_FOR_VERDICT = { [MATCH]: 'CHECK_MATCHED', [MISMATCH]: 'HOLD_FOR_MANUAL_CALLBACK' } as const;

const json = (status: number, value: unknown): HttpResult => ({ status, body: JSON.stringify(value) });

/** True when both values are addresses the one strict reader accepts and they name the same address. */
function sameAddress(a: unknown, b: unknown): boolean {
  try {
    return strictAddress(a, 'address') === strictAddress(b, 'address');
  } catch {
    return false;
  }
}

export function handleResult(deps: Pick<ReleaseDeps, 'db' | 'clock' | 'domain'>, orderIdParam: string, raw: unknown): HttpResult {
  const orderId = orderIdParam.toLowerCase() as Hex;
  let result;
  let verdictCode: number;
  let resultOutcomeSalt: Hex;
  try {
    const b = raw as { result?: unknown; opening?: { verdictCode?: unknown; resultOutcomeSalt?: unknown } };
    result = parseSigned('VerificationResult', b.result);
    const code = b.opening?.verdictCode;
    if (typeof code !== 'number' || (code !== MATCH && code !== MISMATCH)) throw new Error('verdict');
    verdictCode = code;
    if (typeof b.opening?.resultOutcomeSalt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(b.opening.resultOutcomeSalt)) {
      throw new Error('salt');
    }
    resultOutcomeSalt = b.opening.resultOutcomeSalt.toLowerCase() as Hex;
  } catch {
    return json(400, { code: 'MALFORMED_REQUEST' });
  }

  const row = readReservation(deps.db, orderId);
  if (row === undefined || row.state !== 'DELIVERED' || row.receipt === null) return json(404, { code: 'NO_RECEIPT' });
  const { receipt } = row;
  const r = result.message;
  if (!signedBy(deps.domain, 'VerificationResult', result, row.providerSigner)) return json(401, { code: 'BAD_SIGNATURE' });
  if (r.orderId !== orderId || r.releaseReceiptHash !== digestOf(deps.domain, 'ReleaseReceipt', receipt.message)) {
    return json(403, { code: 'BINDING_MISMATCH' });
  }
  if (outcomeCommit(orderId, resultOutcomeSalt, verdictCode as typeof MATCH | typeof MISMATCH) !== r.outcomeCommit) {
    return json(403, { code: 'OPENING_MISMATCH' });
  }
  if (!r.checkCompleted) return json(403, { code: 'CHECK_INCOMPLETE' });
  // A reservation carried over from a store written before schema versions has no recorded fee.
  if (row.agreedFee === null) return json(409, { code: 'AGREED_FEE_UNKNOWN' });
  if (r.invoicedFee !== row.agreedFee) return json(403, { code: 'FEE_MISMATCH' });
  if (!sameAddress(lookupRoute(deps.db, row.providerSigner)?.payoutAddress, r.payoutRecipient)) {
    return json(403, { code: 'RECIPIENT_MISMATCH' });
  }
  if (r.completedAt < receipt.message.releasedAt) return json(403, { code: 'TIMESTAMP_ORDER' });

  const status = STATUS_FOR_VERDICT[verdictCode as typeof MATCH | typeof MISMATCH];
  let now: bigint;
  try {
    now = readClock(deps.clock);
  } catch (err) {
    if (err instanceof ClockOutOfRange) return json(503, { code: 'CLOCK_OUT_OF_RANGE' });
    throw err;
  }
  const storedStatus = writeTransaction(deps.db, () => {
    deps.db
      .prepare('INSERT OR IGNORE INTO payables_status (order_id, status, result_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(orderId, status, JSON.stringify(raw), now);
    return (deps.db.prepare('SELECT status FROM payables_status WHERE order_id = ?').get(orderId) as { status: string }).status;
  });
  return json(200, { orderId, status: storedStatus });
}
