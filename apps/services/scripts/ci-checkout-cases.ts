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
  'T5d-i': [
    'a first request after quote expiry: 403 QUOTE_EXPIRED, no effect',
    'QUOTE_EXPIRED: acceptedAt after quoteExpiry on a fresh request, while the service clock is before quoteExpiry',
    'TIMESTAMP_ORDER: an acceptance signed before the quote',
  ],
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


const NOT_ON_HEAD = new Set<Case>([
  'T1', 'T2', 'T3', 'T4', 'T5a', 'T5b', 'T5c', 'T5d-ii', 'T5e', 'T6',
  'T7a-i', 'T7a-ii', 'T7a-iii', 'T7b', 'T7c', 'T8a', 'T8b', 'T8c', 'T8d', 'T9a', 'T10a',
]);

export async function runCheckoutCases() {
  const services = resolve(import.meta.dirname, '..');
  const contracts = resolve(services, '../../contracts');
  const opts = { encoding: 'utf8' as const, maxBuffer: 64 * 1024 * 1024 };
  const forge = spawnSync('forge', ['test'], { ...opts, cwd: contracts });
  if (forge.status !== 0) throw new Error('contract tests failed');
  const passedContracts = new Set(Array.from(forge.stdout.matchAll(/\[PASS\]\s+(test\w+)\(/g), m => m[1]!));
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
  for (const id of CASES) console.log(checkoutCaseResult(id, passedContracts, passedServices));
}

export function checkoutCaseResult(id: Case, passedContracts: ReadonlySet<string>, passedServices: ReadonlySet<string>) {
  const contract = FOUNDRY[id];
  const service = SERVICE_TESTS[id] ?? [];
  if (contract && !passedContracts.has(contract)) throw new Error('missing mapped contract test for ' + id);
  if (service.some(name => !passedServices.has(name))) throw new Error('missing mapped service test for ' + id);
  if (contract && NOT_ON_HEAD.has(id)) return 'PARTIAL ' + id + ': Foundry passed, remaining checks are not on this head';
  if (NOT_ON_HEAD.has(id)) return 'NOT RUN ' + id + ': not on this head';
  if (!contract && !service.length) throw new Error('no tests mapped for ' + id);
  return 'PASS ' + id;
}
