import { readFileSync } from 'node:fs';
import type { RecordDomain } from '@euthyna/shared';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

// Public addresses every service pins, the signing domain, and private keys read from the
// environment. A key whose address differs from the pinned address stops the service.

export interface ProviderIdentity {
  readonly signer: Address;
  readonly payout: Address;
}

export interface Pinned {
  readonly bankAuthority: Address;
  readonly releaseAuthority: Address;
  readonly buyerAgent: Address;
  readonly providers: Readonly<Record<'alpha' | 'beta', ProviderIdentity>>;
}

export function loadPinned(path: string): Pinned {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as {
    bankAuthority: string;
    releaseAuthority: string;
    buyerAgent: string;
    providers: Record<'alpha' | 'beta', { signer: string; payout: string }>;
  };
  const provider = (p: { signer: string; payout: string }): ProviderIdentity => ({
    signer: getAddress(p.signer),
    payout: getAddress(p.payout),
  });
  return {
    bankAuthority: getAddress(raw.bankAuthority),
    releaseAuthority: getAddress(raw.releaseAuthority),
    buyerAgent: getAddress(raw.buyerAgent),
    providers: { alpha: provider(raw.providers.alpha), beta: provider(raw.providers.beta) },
  };
}

export function domainFromEnv(env: NodeJS.ProcessEnv = process.env): RecordDomain {
  // Both values come from the deployment's chain.env; neither has a default. The shared domain type
  // holds the chain ID as a number, so the exact decimal text is checked against 1..2^53 - 1 before
  // it is converted: no value is rounded on the way in.
  const text = env.RECORD_CHAIN_ID;
  if (text === undefined) throw new Error('RECORD_CHAIN_ID must be set');
  if (!/^[1-9][0-9]*$/.test(text) || BigInt(text) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('RECORD_CHAIN_ID must be a decimal integer from 1 to 2^53 - 1');
  }
  const chainId = Number(text);
  const contract = env.RECORD_VERIFYING_CONTRACT;
  if (contract === undefined) throw new Error('RECORD_VERIFYING_CONTRACT must be set');
  return { name: 'SettlementVault', version: '1', chainId, verifyingContract: getAddress(contract) };
}

export function keyFromEnv(variable: string, expected: Address, env: NodeJS.ProcessEnv = process.env): Hex {
  const key = env[variable];
  if (key === undefined || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${variable} is missing or malformed`);
  if (privateKeyToAddress(key as Hex) !== expected) {
    throw new Error(`${variable} does not belong to the pinned address ${expected}`);
  }
  return key as Hex;
}
