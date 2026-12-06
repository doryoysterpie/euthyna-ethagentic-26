import { readFileSync } from 'node:fs';
import { strictAddress, type RecordDomain } from '@euthyna/shared';
import type { Address, Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { parseStrictJson } from './chain/strict-json.ts';

// Public addresses every service pins, the signing domain, and private keys read from the
// environment. A key whose address differs from the pinned address stops the service. Every
// refusal is a fixed message that quotes no value it read.

// The one address reader (packages/shared/src/address.ts), shared with the verifier's manifest
// parser: single case or a valid EIP-55 checksum, and never the zero address.
export { strictAddress };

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

const PINNED_INVALID = 'the addresses file does not hold the pinned addresses';

export function loadPinned(path: string): Pinned {
  let raw: {
    bankAuthority?: unknown;
    releaseAuthority?: unknown;
    buyerAgent?: unknown;
    providers?: Partial<Record<'alpha' | 'beta', { signer?: unknown; payout?: unknown }>>;
  };
  try {
    raw = parseStrictJson(readFileSync(path, 'utf8')) as typeof raw;
  } catch {
    throw new Error(PINNED_INVALID);
  }
  if (typeof raw !== 'object' || raw === null || typeof raw.providers !== 'object' || raw.providers === null) throw new Error(PINNED_INVALID);
  // Every pinned address is an authority (a signer, a payout recipient, or a role the vault checks),
  // so the zero address, which no key controls, is refused for each one: strictAddress refuses it, with
  // every malformed form, and is the only check of either here.
  const authority = (v: unknown): Address => strictAddress(v, PINNED_INVALID);
  const provider = (p: { signer?: unknown; payout?: unknown } | undefined): ProviderIdentity => {
    if (typeof p !== 'object' || p === null) throw new Error(PINNED_INVALID);
    return { signer: authority(p.signer), payout: authority(p.payout) };
  };
  return {
    bankAuthority: authority(raw.bankAuthority),
    releaseAuthority: authority(raw.releaseAuthority),
    buyerAgent: authority(raw.buyerAgent),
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
  const verifyingContract = strictAddress(contract, 'RECORD_VERIFYING_CONTRACT must be a checksummed or single-case 20-byte hex address');
  return { name: 'SettlementVault', version: '1', chainId, verifyingContract };
}

/**
 * The key in `variable`, which must belong to `expected`. The pinned address is read by the one strict
 * reader first (any single case, or a valid checksum; never zero) and compared, and named in a
 * refusal, in its checksummed form; one the reader refuses is never quoted.
 */
export function keyFromEnv(variable: string, expected: Address, env: NodeJS.ProcessEnv = process.env): Hex {
  const key = env[variable];
  if (key === undefined || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${variable} is missing or malformed`);
  const pinned = strictAddress(expected, `the address pinned for ${variable} is not an address`);
  if (privateKeyToAddress(key as Hex) !== pinned) {
    throw new Error(`${variable} does not belong to the pinned address ${pinned}`);
  }
  return key as Hex;
}
