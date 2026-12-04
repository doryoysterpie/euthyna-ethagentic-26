// Synthetic vendor directory, identical in both providers: 25 made-up vendors, each mapped to a
// made-up payee account reference. The check answers one question: does the pair
// (vendor_id, payee_account_ref) match this directory's record?

const generated: Array<[string, string]> = Array.from({ length: 24 }, (_, i) => [
  `VND-${448110 + i * 7}`,
  `INST00${(i % 9) + 1}-TR${20500 + i}-ACCT${8841300 + i * 13}`,
]);

export const DIRECTORY: ReadonlyMap<string, string> = new Map([
  ['VND-448102', 'INST003-TR20491-ACCT8841209'],
  ...generated,
]);

let invocations = 0n;

export function pairMatches(vendorId: string, payeeAccountRef: string): boolean {
  invocations += 1n;
  return DIRECTORY.get(vendorId) === payeeAccountRef;
}

/** How many times this process has run the directory check. */
export function matcherInvocations(): bigint {
  return invocations;
}
