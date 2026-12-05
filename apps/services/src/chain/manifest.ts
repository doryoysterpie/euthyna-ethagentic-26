import { readFileSync } from 'node:fs';
import type { RecordDomain } from '@euthyna/shared';
import { getAddress, type Address } from 'viem';

// The deployment manifest is an input: a local Anvil manifest and a Sepolia manifest have the same
// shape, so moving chains changes the file and the RPC URL, never the code. The manifest pins each
// provider's signer and payout recipient; the relayer checks the signed records and the transfer
// against those pins, as verifyctl does.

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

export function parseManifest(raw: unknown): Manifest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('manifest must be a JSON object');
  const m = raw as Record<string, unknown>;
  const addressIn = (o: Record<string, unknown>, key: string, path: string): Address => {
    const v = o[key];
    if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`manifest.${path} must be an address`);
    return getAddress(v);
  };
  const address = (key: string): Address => addressIn(m, key, key);
  const provider = (name: ProviderName) => {
    const all = m.providers;
    const p = typeof all === 'object' && all !== null ? (all as Record<string, unknown>)[name] : undefined;
    if (typeof p !== 'object' || p === null || Array.isArray(p)) throw new Error(`manifest.providers.${name} must be an object`);
    const o = p as Record<string, unknown>;
    return { signer: addressIn(o, 'signer', `providers.${name}.signer`), payoutRecipient: addressIn(o, 'payoutRecipient', `providers.${name}.payoutRecipient`) };
  };
  const int = (key: string): number => {
    const v = Number(m[key]);
    if (!Number.isInteger(v) || v < 0) throw new Error(`manifest.${key} must be a non-negative integer`);
    return v;
  };
  return {
    chainId: int('chainId'),
    settlementVault: address('settlementVault'),
    mockUSDC: address('mockUSDC'),
    paymentTokenDecimals: int('paymentTokenDecimals'),
    bankAuthority: address('bankAuthority'),
    releaseAuthority: address('releaseAuthority'),
    buyerAgent: address('buyerAgent'),
    providers: { alpha: provider('alpha'), beta: provider('beta') },
  };
}

export function loadManifest(path: string): Manifest {
  return parseManifest(JSON.parse(readFileSync(path, 'utf8')));
}

export function domainOf(manifest: Manifest): RecordDomain {
  return { name: 'SettlementVault', version: '1', chainId: manifest.chainId, verifyingContract: manifest.settlementVault };
}
