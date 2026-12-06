import { checkArtifactAbi, PINNED_ABI, type PinnedContract } from '@euthyna/shared';
import type { Abi } from 'viem';
import { InvalidArtifact } from './contracts.ts';

// The ABIs the runner, settle, the read-back and the deployer use are the pinned ABIs in
// packages/shared/src/pinned-abi.ts, taken from the forge build of contracts/src with internalType
// left out; the verifier's Stage 3 reads the same module. A build artifact is only compared with
// them: it must hold exactly the pinned entries (checkArtifactAbi), so an extra function, event or
// error, an entry that shares a name with a pinned one, a null entry, or any difference in a name, a
// type, a tuple component, an indexed flag or a state mutability is InvalidArtifact before anything
// is read or sent. No artifact entry is ever merged into an ABI or used for a lookup.

type Entry<C extends PinnedContract> = (typeof PINNED_ABI)[C][number];
type Named<C extends PinnedContract> = Extract<Entry<C>, { name: string }>;

/** The pinned entries of each contract by name, and each contract's constructor under 'constructor'. */
export const PINNED = Object.fromEntries(
  (Object.keys(PINNED_ABI) as PinnedContract[]).map((c) => [
    c,
    Object.fromEntries(PINNED_ABI[c].map((e) => [e.type === 'constructor' ? 'constructor' : (e as { name: string }).name, e])),
  ]),
) as unknown as {
  readonly [C in PinnedContract]: { readonly [N in Named<C>['name']]: Extract<Named<C>, { name: N }> } & { readonly constructor: Extract<Entry<C>, { type: 'constructor' }> };
};

/** The pinned ABI of `contract`, once `abi` holds exactly its entries; otherwise InvalidArtifact. */
export function pinnedAbi<C extends PinnedContract>(abi: unknown, contract: C): (typeof PINNED_ABI)[C] {
  try {
    checkArtifactAbi(abi, contract);
  } catch {
    throw new InvalidArtifact(`${contract}: the artifact ABI differs from the pinned ABI`);
  }
  return PINNED_ABI[contract];
}

/** The pinned entry `key` of `contract`, once `abi` holds exactly the pinned entries (pinnedAbi). */
export function pinnedEntry<C extends PinnedContract, K extends keyof (typeof PINNED)[C] & string>(abi: unknown, contract: C, key: K): (typeof PINNED)[C][K] {
  pinnedAbi(abi, contract);
  return PINNED[contract][key];
}

export type { Abi };
