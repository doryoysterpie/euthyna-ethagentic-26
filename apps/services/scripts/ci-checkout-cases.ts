import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { countTests } from './ci-test-command.ts';

export const CASES = [
  'T1', 'T2', 'T3', 'T4', 'T5a', 'T5b', 'T5c', 'T5d-i', 'T5d-ii', 'T5e', 'T6',
  'T7a-i', 'T7a-ii', 'T7a-iii', 'T7b', 'T7c', 'T8a', 'T8b', 'T8c', 'T8d', 'T9a',
  'T10a', 'T10b', 'T10c', 'T10d', 'T10e',
] as const;
type Case = (typeof CASES)[number];

const FOUNDRY: Partial<Record<Case, string>> = {
  T5a: 'testFeeMismatch',
  T5b: 'testRecipientMismatch',
  T5c: 'testOrderBindingMismatch',
  'T5d-ii': 'testQuoteExpired',
  T5e: 'testMandateExpired',
  T6: 'testOrderAlreadySettled',
};

const SERVICE_TESTS: Partial<Record<Case, string[]>> = {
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


export async function runCheckoutCases() {
  const services = resolve(import.meta.dirname, '..');
  const contracts = resolve(services, '../../contracts');
  const opts = { encoding: 'utf8' as const, maxBuffer: 64 * 1024 * 1024 };
  const forge = spawnSync('forge', ['test'], { ...opts, cwd: contracts });
  if (forge.status !== 0) throw new Error('contract tests failed');
  const passedContracts = new Set(Array.from(forge.stdout.matchAll(/\[PASS\]\s+(test\w+)\(/g), m => m[1]));
  if (!passedContracts.size) throw new Error('empty contract test results');
  const suite = spawnSync(process.execPath, ['--test', '--test-concurrency=3', '--test-reporter=tap', 'test/**/*.test.ts'],
    { ...opts, cwd: services, env: { ...process.env, CONTRACTS_OUT: resolve(contracts, 'out') } });
  if (suite.status !== 0) throw new Error('service tests failed');
  await countTests(suite.stdout.split('\n'), false);
  const passedServices = new Set<string>();
  for (const line of suite.stdout.split('\n')) {
    const match = /^\s*ok \d+ - (.+)$/.exec(line);
    if (match && !/ # (?:SKIP|TODO)\b/i.test(line)) passedServices.add(match[1]!.replaceAll('\\#', '#'));
  }
  for (const id of CASES) {
    const contract = FOUNDRY[id];
    const service = SERVICE_TESTS[id] ?? [];
    const complete = (contract !== undefined || service.length > 0) &&
      (contract === undefined || passedContracts.has(contract)) && service.every(name => passedServices.has(name));
    console.log((complete ? 'PASS ' : 'NOT RUN ') + id);
  }
}
