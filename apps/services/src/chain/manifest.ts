import { readFileSync } from 'node:fs';
import type { RecordDomain } from '@euthyna/shared';
import type { Address } from 'viem';
import { requireManifest, strictManifest } from './verifier.ts';

export { InvalidManifest, requireManifest } from './verifier.ts';

// The deployment manifest is an input: a local Anvil manifest and a Sepolia manifest have the same
// shape, so moving chains changes the file and the RPC URL, never the code. It is parsed with
// packages/verifier's parser, so the host refuses every manifest verifyctl refuses.

export type ProviderName = 'alpha' | 'beta';

/** Each provider's pinned signer and payout recipient, as packages/verifier reads them from the manifest. */
export type ProviderPins = Readonly<Record<ProviderName, { readonly signer: Address; readonly payoutRecipient: Address }>>;

/** The deployment: chain, contracts and roles. */
export interface ChainManifest {
  readonly chainId: number;
  readonly settlementVault: Address;
  readonly mockUSDC: Address;
  readonly paymentTokenDecimals: number;
  readonly bankAuthority: Address;
  readonly releaseAuthority: Address;
  readonly buyerAgent: Address;
}

/** The deployment and the provider pins. */
export interface Manifest extends ChainManifest {
  readonly providers: ProviderPins;
}

export function pinsOf(pinned: { providers: Readonly<Record<ProviderName, { signer: Address; payout: Address }>> }): ProviderPins {
  return {
    alpha: { signer: pinned.providers.alpha.signer, payoutRecipient: pinned.providers.alpha.payout },
    beta: { signer: pinned.providers.beta.signer, payoutRecipient: pinned.providers.beta.payout },
  };
}

/**
 * The manifest as packages/verifier reads it (src/chain/verifier.ts): from its JSON text or a parsed
 * value. JSON text is first read by parseStrictJson, so a member held twice (a second chainId, even
 * with the same value) or a number that does not read back exactly is refused; the verifier's parser
 * then reads the same text. Every reader of a manifest file (loadManifest, check-deployment and
 * deploy-local's read-back) comes through here.
 */
export function parseManifest(raw: unknown): Manifest {
  return strictManifest(raw);
}

/** Reads the manifest file's JSON text with parseManifest. */
export function loadManifest(path: string): Manifest {
  return parseManifest(readFileSync(path, 'utf8'));
}

export function domainOf(manifest: Manifest): RecordDomain {
  const m = requireManifest(manifest, 'domainOf');
  return { name: 'SettlementVault', version: '1', chainId: m.chainId, verifyingContract: m.settlementVault };
}
