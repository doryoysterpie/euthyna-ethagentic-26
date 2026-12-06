// The address forms every manifest slot is tested with through settle and run-order, and the nine
// slots: the three roles, each provider's signer and payout, the token and the vault. Each form is
// refused by the one strict reader (packages/shared/src/address.ts) the verifier's manifest parser
// and the services both use.

import { getAddress } from 'viem';

export const ADDRESS_MARKER = 'ADDRESS-FORM-MARKER-5c7e';
const MIXED = getAddress(`0x${'ab'.repeat(20)}`);
const letter = [...MIXED].findIndex((c, i) => i > 1 && /[a-fA-F]/.test(c));
const flipped = MIXED[letter] === MIXED[letter]!.toLowerCase() ? MIXED[letter]!.toUpperCase() : MIXED[letter]!.toLowerCase();

export const ADDRESS_FORMS: readonly (readonly [string, string])[] = [
  ['0x1', '0x1'],
  ['short hex (39 digits)', `0x${'a'.repeat(39)}`],
  ['long hex (41 digits)', `0x${'a'.repeat(41)}`],
  ['a bad checksum', MIXED.slice(0, letter) + flipped + MIXED.slice(letter + 1)],
  ['a non-hex marker', ADDRESS_MARKER],
  ['zero', `0x${'0'.repeat(40)}`],
];

type ManifestLike = Record<string, any>;
export const MANIFEST_SLOTS: readonly (readonly [string, (m: ManifestLike, v: string) => void])[] = [
  ['bankAuthority', (m, v) => (m.bankAuthority = v)],
  ['releaseAuthority', (m, v) => (m.releaseAuthority = v)],
  ['buyerAgent', (m, v) => (m.buyerAgent = v)],
  ['alpha signer', (m, v) => (m.providers.alpha.signer = v)],
  ['alpha payout', (m, v) => (m.providers.alpha.payoutRecipient = v)],
  ['beta signer', (m, v) => (m.providers.beta.signer = v)],
  ['beta payout', (m, v) => (m.providers.beta.payoutRecipient = v)],
  ['mockUSDC', (m, v) => (m.mockUSDC = v)],
  ['settlementVault', (m, v) => (m.settlementVault = v)],
];
