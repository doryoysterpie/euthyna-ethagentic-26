import { readFileSync } from 'node:fs';
import type { RecordDomain } from '@euthyna/shared';
import { getAddress, type Address } from 'viem';

// The deployment manifest is an input: a local Anvil manifest and a Sepolia manifest have the same
// shape, so moving chains changes the file and the RPC URL, never the code.

export interface Manifest {
  readonly chainId: number;
  readonly settlementVault: Address;
  readonly mockUSDC: Address;
  readonly paymentTokenDecimals: number;
  readonly bankAuthority: Address;
  readonly releaseAuthority: Address;
  readonly buyerAgent: Address;
}

export function parseManifest(raw: unknown): Manifest {
  const m = raw as Record<string, unknown>;
  const address = (key: string): Address => {
    const v = m[key];
    if (typeof v !== 'string') throw new Error(`manifest.${key} must be an address`);
    return getAddress(v);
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
  };
}

export function loadManifest(path: string): Manifest {
  return parseManifest(JSON.parse(readFileSync(path, 'utf8')));
}

export function domainOf(manifest: Manifest): RecordDomain {
  return { name: 'SettlementVault', version: '1', chainId: manifest.chainId, verifyingContract: manifest.settlementVault };
}
