import type { RpcUrls } from './settle.ts';
// The host's pre-settle checks are the verifier's own: packages/verifier's manifest parser and the
// functions verifyctl runs for Stage 1 (signatures and authorities) and Stage 2 (links, openings, fees,
// payout and time order), called on the bundle and the host manifest, and Stage 3 (the settlement
// as the chain holds it) after settleOrder. Built by scripts/build-verifier.ts.

import { parseBundle, parseManifest } from '../../../../packages/verifier/dist/src/input.js';
import { parseIntegerJson } from '../../../../packages/verifier/dist/src/json.js';
import { chainStage } from '../../../../packages/verifier/dist/src/chain.js';
import { links, orderContext, signatures } from '../../../../packages/verifier/dist/src/local.js';
import type { Manifest } from '../../../../packages/verifier/dist/src/input.js';
import type { Stage } from '../../../../packages/verifier/dist/src/report.js';
import { parseStrictJson } from './strict-json.ts';

export type { Manifest, Stage };

/** True when verifyctl's JSON reader accepts `text`: it refuses a key held twice with different values. */
export function readsAsVerifyctl(text: string): boolean {
  try {
    parseIntegerJson(text);
    return true;
  } catch {
    return false;
  }
}

/** A manifest as verifyctl reads it: the JSON text, or the parsed value. */
export function verifierManifest(value: unknown): Manifest {
  return parseManifest(value);
}

/**
 * The manifest as the host reads it: JSON text is first read by parseStrictJson (a member held twice
 * or an inexact number is refused), then the text or value goes through verifyctl's parser, whose
 * every address goes through the one strict reader. src/chain/manifest.ts's parseManifest is this.
 */
export function strictManifest(value: unknown): Manifest {
  if (typeof value === 'string') parseStrictJson(value);
  return verifierManifest(value);
}

/** A manifest handed to an exported function that the host's parser refuses; the message names the function, never the value. */
export class InvalidManifest extends Error {}

/**
 * Every exported function that takes a manifest runs it through this first, before it reads the chain
 * or anything else, and uses only the parsed result: a value parseManifest refuses (a bad mixed-case
 * checksum, a zero or non-hex address in any slot) is refused here, and a form it accepts (an address
 * written all upper case) is read as its checksummed form.
 */
export function requireManifest(value: unknown, where: string): Manifest {
  try {
    return strictManifest(value);
  } catch {
    throw new InvalidManifest(`${where}: the manifest is not a valid manifest`);
  }
}

export interface LocalStages {
  readonly stage1: Stage;
  readonly stage2: Stage;
  /** The provider whose quote the signed acceptance selects, if any. */
  readonly winner: 'alpha' | 'beta' | undefined;
}

/** verifyctl's Stages 1 and 2 on `bundleText` (the audit bundle's JSON text) and `manifest`. */
export async function localStages(manifest: Manifest, bundleText: string): Promise<LocalStages> {
  const order = orderContext(requireManifest(manifest, 'localStages'), parseBundle(bundleText));
  return { stage1: await signatures(order), stage2: links(order), winner: order.winner };
}

/** True when both stages pass. */
export function passed(s: LocalStages): boolean {
  return s.stage1.status === 'PASS' && s.stage2.status === 'PASS';
}

/** verifyctl's Stage 3 on the settlement transaction `tx`, read through `rpcUrl`, for `bundleText` and `manifest`. */
export async function chainStage3(manifest: Manifest, bundleText: string, rpcUrl: RpcUrls, tx: `0x${string}`): Promise<Stage> {
  const order = orderContext(requireManifest(manifest, 'chainStage3'), parseBundle(bundleText));
  return (await chainStage(order, { mode: 'rpc', tx, urls: typeof rpcUrl === 'string' ? [rpcUrl] : [...rpcUrl] })).stage;
}
