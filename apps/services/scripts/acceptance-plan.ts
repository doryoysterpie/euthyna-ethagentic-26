import type { RequiredPart } from './acceptance-parts.ts';

export const CASES = [
  'T1', 'T2', 'T3', 'T4', 'T5a', 'T5b', 'T5c', 'T5d-i', 'T5d-ii', 'T5e', 'T6',
  'T7a-i', 'T7a-ii', 'T7a-iii', 'T7b', 'T7c', 'T8a', 'T8b', 'T8c', 'T8d', 'T9a', 'T9b', 'T9c', 'T9d',
  'T10a', 'T10b', 'T10c', 'T10d', 'T10e',
  'E12-runner', 'E12-failover', 'E12-unconfirmed', 'E12-cached', 'T9a-overlap',
] as const;
export type Case = (typeof CASES)[number];

export const FOUNDRY: Partial<Record<Case, string>> = {
  T5a: 'testFeeMismatch',
  T5b: 'testRecipientMismatch',
  T5c: 'testOrderBindingMismatch',
  'T5d-ii': 'testQuoteExpired',
  T5e: 'testMandateExpired',
  T6: 'testOrderAlreadySettled',
};

export const SERVICE_TESTS: Partial<Record<Case, string[]>> = {
  T3: ['Order #2: a first request for customer_name is refused with no effect, the second request on the same order settles to beta'],
  T4: ['no compliant quote: no release is attempted and nothing is delivered'],
  T5a: ['T5a: a result signed with invoicedFee 4500000 against an agreed 4000000 reverts FeeMismatch'],
  T5b: ['T5b: a result naming the unselected provider\'s payout address, then an outside address, reverts RecipientMismatch both times'],
  T5c: ['T5c: beta\'s genuine result from settled order A placed in order B\'s envelope reverts OrderBindingMismatch'],
  'T5d-i': [
    'a first request after quote expiry: 403 QUOTE_EXPIRED, no effect',
    'QUOTE_EXPIRED: acceptedAt after quoteExpiry on a fresh request, while the service clock is before quoteExpiry',
    'TIMESTAMP_ORDER: an acceptance signed before the quote',
  ],
  'T5d-ii': ['T5d-ii: a receipt with authorizedAt after quoteExpiry, then an acceptance with acceptedAt after quoteExpiry, each revert QuoteExpired'],
  T5e: ['T5e: a valid envelope submitted one second after mandate expiry reverts MandateExpired'],
  T6: ['T6: resubmitting a settled envelope reverts OrderAlreadySettled and beta is paid 4000000 once'],
  T8c: ['8c: the /deliver payload holds the two permitted values and salts and none of the other seven'],
  T9a: [
    'T9a case 1: after quote expiry, overlapping retries fetch the stored ack, one check, settled once',
    'T9a case 2: after mandate expiry the identical retry still returns the evidence and sends no value',
    'T9a case 3: two overlapping first requests make one reservation and one stored delivery, same bytes',
  ],
  T9b: ['T9b: receipt response lost: the identical retry returns the stored receipt byte for byte and contacts no provider; one delivery, one check, one payment'],
  T9c: ['T9c: /verify response lost: the retry returns the stored result byte for byte and the check counter reads 1; one delivery, one payment'],
  T9d: ['T9d: the first /deliver never reaches the provider and the mandate expires: the resend is refused 403 MANDATE_EXPIRED, no field byte, row RESERVED, no payment'],
  'T9a-overlap': [
    'retry RESERVED, beta holds no record, mandate live: 20 overlapping retries resend once and return identical bytes',
    'retry RESERVED, beta holds no record, after mandate expiry: 20 overlapping retries are refused MANDATE_EXPIRED and no value is sent',
    'retry RESERVED, acknowledgement lost, after quote expiry: 20 overlapping retries issue one receipt from the stored ack and resend nothing',
    'retry DELIVERED: 20 overlapping retries return the stored bytes and contact no provider',
    '/verify repeated 20 times at once for one deliveryId: identical stored result, the check runs once',
  ],
  T10a: ['T10a: two competing acceptances on an order both quotes comply with: one reservation, one 409, one provider holds fields, one payment settles'],
  T10b: [
    'a forged request signature: 401 BAD_SIGNATURE, no reservation, nothing sent',
    'a request naming a different acceptance: 403 BINDING_MISMATCH, no effect',
  ],
  T10c: [
    'a quote from a signer that is not a pinned provider: 403 BINDING_MISMATCH, no effect',
    'a wrong payout address: 403 RECIPIENT_MISMATCH for the other provider\'s address and for an outside one',
  ],
  T10d: ['a delivery address in the body is never contacted'],
  T10e: [
    'a forbidden field with its own allowlist in the body: 403 FIELD_NOT_PERMITTED, no effect',
    'a field-name opening that does not match the signed request: 403 OPENING_MISMATCH, no effect',
    'a second bank-signed mandate for the same order: 403 UNKNOWN_MANDATE, no effect',
  ],
};

const containerParts: Partial<Record<Case, string[]>> = {
  "T1": [
    "all five scenarios finish on the same containers",
    "Order #1 settles to beta at 4000000, every runner check",
    "Order #4 settles to alpha at 3000000, every runner check",
    "verifyctl Order #1 Stage 1 PASS",
    "verifyctl Order #1 Stage 2 PASS",
    "verifyctl Order #1 Stage 3 PASS",
    "verifyctl Order #4 Stage 1 PASS",
    "verifyctl Order #4 Stage 2 PASS",
    "verifyctl Order #4 Stage 3 PASS"
  ],
  "T2": [
    "Order #5: MISMATCH, HOLD_FOR_MANUAL_CALLBACK, 4000000 paid to beta, every runner check",
    "verifyctl Order #5 Stage 1 PASS",
    "verifyctl Order #5 Stage 2 PASS",
    "verifyctl Order #5 Stage 3 PASS",
    "Order #5 result has checkCompleted = true"
  ],
  "T3": [
    "Order #2: first request 403 FIELD_NOT_PERMITTED with no outbound request, second request settles 4000000 to beta",
    "verifyctl Order #2 Stage 1 PASS",
    "verifyctl Order #2 Stage 2 PASS",
    "verifyctl Order #2 Stage 3 PASS"
  ],
  "T4": [
    "Order #3: NO_ELIGIBLE_PROVIDER, nothing sent, no reservation, no delivery, no transaction"
  ],
  "T7a-i": [
    "opened verdict edited Stage 1 PASS",
    "opened verdict edited Stage 2 FAIL with OPENING_MISMATCH",
    "opened verdict edited Stage 3 PASS"
  ],
  "T7a-ii": [
    "opened released name edited Stage 1 PASS",
    "opened released name edited Stage 2 FAIL with OPENING_MISMATCH",
    "opened released name edited Stage 3 PASS"
  ],
  "T7a-iii": [
    "signed agreedFee edited without re-signing Stage 1 FAIL with UNTRUSTED_AUTHORITY@acceptance",
    "signed agreedFee edited without re-signing Stage 2 FAIL with FEE_MISMATCH@acceptance.agreedFee, LINK_MISMATCH@receipt.acceptanceHash",
    "signed agreedFee edited without re-signing Stage 3 FAIL with ANCHOR_HASH_MISMATCH"
  ],
  "T7b": [
    "the verdict is rewritten with a fresh salt and a new result signature",
    "verifyctl order1-beta-resigned-tamper.json Stage 1 PASS",
    "verifyctl order1-beta-resigned-tamper.json Stage 2 PASS",
    "verifyctl order1-beta-resigned-tamper.json Stage 3 FAIL with ANCHOR_HASH_MISMATCH"
  ],
  "T7c": [
    "verifyctl rogue-authority-bundle.json Stage 1 FAIL with UNTRUSTED_AUTHORITY@mandate",
    "verifyctl rogue-authority-bundle.json Stage 2 (not asserted)",
    "verifyctl rogue-authority-bundle.json Stage 3 FAIL with WRONG_VAULT"
  ],
  "T8a": [
    "vault-release opens its own store; buyer-agent opening /data/vault/vault.sqlite fails with EACCES"
  ],
  "T8b": [
    "order1: buyer holds no value or value salt; winner one delivery of two fields; loser nothing",
    "order4: buyer holds no value or value salt; winner one delivery of two fields; loser nothing"
  ],
  "T8c": [
    "order1: calldata clean; bundle holds no value or value salt and holds the metadata salts",
    "order4: calldata clean; bundle holds no value or value salt and holds the metadata salts"
  ],
  "T8d": [
    "isolation command succeeds",
    "each container holds only its own key name, no mounted secret file, no deployer or relayer key, no test clock offset"
  ]
};
const outageParts: Partial<Record<Case, string[]>> = {
  "E12-runner": [
    "order1 settles with RPC endpoints 1 and 2 down, run-order exits 0, every runner check",
    "order4 settles with RPC endpoints 1 and 2 down, run-order exits 0, every runner check",
    "endpoints 1 and 2 were tried and carried nothing; endpoint 3 carried the calls"
  ],
  "E12-failover": [
    "order1: verifyctl stages PASS, PASS, PASS, exit 0, endpoint use and status lines as the mode requires",
    "order4: verifyctl stages PASS, PASS, PASS, exit 0, endpoint use and status lines as the mode requires"
  ],
  "E12-unconfirmed": [
    "order1: verifyctl stages PASS, PASS, UNCONFIRMED, exit nonzero, endpoint use and status lines as the mode requires",
    "order4: verifyctl stages PASS, PASS, UNCONFIRMED, exit nonzero, endpoint use and status lines as the mode requires"
  ],
  "E12-cached": [
    "order1: verifyctl stages PASS, PASS, CACHED, exit nonzero, endpoint use and status lines as the mode requires",
    "order4: verifyctl stages PASS, PASS, CACHED, exit nonzero, endpoint use and status lines as the mode requires"
  ]
};

export function requiredParts(c: Case): RequiredPart[] {
  const required = (containerParts[c] ?? []).map(part => ({ stage: 'containers', part }));
  for (const part of outageParts[c] ?? []) required.push({ stage: 'outage', part });
  for (const name of SERVICE_TESTS[c] ?? []) required.push({ stage: 'services', part: `test "${name}"` });
  if (FOUNDRY[c]) required.push({ stage: 'foundry', part: `forge ${FOUNDRY[c]}` });
  if (c === 'T6') required.push({ stage: 'foundry', part: 'contract test command' });
  if (c === 'T9a') required.push({ stage: 'services', part: 'service test command' });
  return required;
}
