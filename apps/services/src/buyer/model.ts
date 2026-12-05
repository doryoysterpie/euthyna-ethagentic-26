import type { FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { chooseQuote, type Decision } from './rule.ts';

// A model step in front of the rule-based buyer. A proposer receives the mandate's terms and the
// quotes and returns a proposal: the hash of the quote it selects and a short rationale. The
// caller enforces the time limit, parses the proposal against a strict schema, and lets the rule
// validate it. A proposal is used only when it names a presented quote the rule finds compliant;
// on a timeout, malformed output or a rejected proposal the rule's own choice is used. Nothing
// here calls a network; the only proposers are the stubs below.

export const MODEL_TIMEOUT_MS = 4000;
export const RATIONALE_MAX_LENGTH = 280;
export const fallbackCauses = {
  timeout: 'timeout',
  malformed: 'malformed answer',
  rejected: 'rejected proposal',
  unreachable: 'unreachable',
  'proposer-error': 'proposer error',
} as const;

export function fallbackBadge(cause: keyof typeof fallbackCauses) {
  return `DETERMINISTIC EVALUATOR FALLBACK: ${fallbackCauses[cause]}. Isolation, reservation, delivery and signatures are live.`;
}

export interface ProposalQuote<P extends string = string> {
  readonly provider: P;
  readonly quoteHash: Hex;
  readonly fee: bigint;
  readonly requiredFields: readonly FieldName[];
}

export interface ProposalInput<P extends string = string> {
  readonly orderId: Hex;
  readonly maxFee: bigint;
  readonly allowedFields: readonly FieldName[];
  readonly quotes: readonly ProposalQuote<P>[];
}

export interface Proposal {
  readonly selectedQuoteHash: Hex;
  readonly rationale: string;
}

/** Returns raw output; the caller parses it. `signal` aborts when the caller's time limit passes. */
export interface QuoteProposer {
  propose(input: ProposalInput, signal: AbortSignal): Promise<unknown>;
}

export class MalformedProposal extends Error {}

/** Exactly two keys: a 32-byte hex quote hash and a non-empty rationale of at most 280 characters. */
export function parseProposal(raw: unknown): Proposal {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new MalformedProposal('not an object');
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 2 || !keys.includes('rationale') || !keys.includes('selectedQuoteHash')) throw new MalformedProposal('unexpected proposal fields');
  const { selectedQuoteHash, rationale } = raw as Record<string, unknown>;
  if (typeof selectedQuoteHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(selectedQuoteHash)) throw new MalformedProposal('selectedQuoteHash');
  if (typeof rationale !== 'string' || rationale.trim() === '' || rationale.length > RATIONALE_MAX_LENGTH || /[0-9a-f]{64}/i.test(rationale)) throw new MalformedProposal('rationale');
  return { selectedQuoteHash: selectedQuoteHash.toLowerCase() as Hex, rationale };
}

export type ModelOutcome = 'used' | keyof typeof fallbackCauses;

export interface ModelDecision<P extends string> extends Decision<P> {
  /** Whose choice and rationale this is. */
  readonly source: 'model' | 'rule';
  readonly model: ModelOutcome;
  /** Why the proposal was not used, when it was not. */
  readonly detail?: string;
}

class TimedOut extends Error {}

async function withinLimit(proposer: QuoteProposer, input: ProposalInput, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const deadline = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Settle as a timeout before the abort lets the proposer settle with its own error.
      reject(new TimedOut(`no proposal within ${timeoutMs} ms`));
      controller.abort();
    }, timeoutMs);
  });
  try {
    const raw = await Promise.race([proposer.propose(structuredClone(input), controller.signal), limit]);
    if (performance.now() >= deadline) {
      controller.abort();
      throw new TimedOut(`no proposal within ${timeoutMs} ms`);
    }
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks the proposer, then validates its proposal with the rule. The rule's decision is the
 * fallback, and the only decision when the proposal names a quote the rule does not find compliant.
 */
export async function decideWithModel<P extends string>(
  proposer: QuoteProposer,
  input: ProposalInput<P>,
  timeoutMs: number = MODEL_TIMEOUT_MS,
  available: () => readonly ProposalQuote<P>[] = () => input.quotes,
): Promise<ModelDecision<P>> {
  const terms = { maxFee: input.maxFee, allowedFields: input.allowedFields };
  const fallback = (model: Exclude<ModelOutcome, 'used'>, detail: string): ModelDecision<P> => ({ ...chooseQuote(terms, available()), source: 'rule', model, detail });

  let raw: unknown;
  try {
    raw = await withinLimit(proposer, input, Math.min(timeoutMs, MODEL_TIMEOUT_MS));
  } catch (err) {
    if (err instanceof TimedOut) return fallback('timeout', 'proposal timed out');
    const reason = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    if (reason instanceof Error && 'code' in reason &&
        ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'].includes(String(reason.code))) {
      return fallback('unreachable', 'proposer unreachable');
    }
    return fallback('proposer-error', 'proposer failed');
  }
  let proposal: Proposal;
  try {
    proposal = parseProposal(raw);
  } catch {
    return fallback('malformed', 'malformed answer');
  }

  const selected = available().find((q) => q.quoteHash.toLowerCase() === proposal.selectedQuoteHash);
  if (selected === undefined) return fallback('rejected', 'the proposal names no presented quote');
  const check = chooseQuote({ maxFee: input.maxFee, allowedFields: input.allowedFields }, [selected]);
  if (check.winner === undefined) return fallback('rejected', `the rule rejects the proposed quote: ${check.rationale}`);
  return { winner: selected, rationale: proposal.rationale, source: 'model', model: 'used' };
}

// ---------------------------------------------------------------------------------------------
// Stubs. No network call; no provider client.

/**
 * A deterministic proposer. `lowest-fee` proposes the cheapest quote whatever it requires, so it
 * proposes a non-compliant quote whenever the cheapest one is; a provider name proposes that one.
 */
export function deterministicProposer(choice: 'lowest-fee' | string): QuoteProposer {
  return {
    async propose(input) {
      const pick =
        choice === 'lowest-fee'
          ? input.quotes.reduce<ProposalQuote | undefined>((best, q) => (best === undefined || q.fee < best.fee ? q : best), undefined)
          : input.quotes.find((q) => q.provider === choice);
      if (pick === undefined) throw new Error('no quote to propose');
      return { selectedQuoteHash: pick.quoteHash, rationale: `stub: ${choice === 'lowest-fee' ? 'lowest fee' : `provider ${choice}`}, ${pick.provider} at ${pick.fee}` };
    },
  };
}

/** A proposer that never answers within the limit, or answers with `output`, which is malformed. */
export function faultyProposer(fault: { readonly kind: 'timeout' } | { readonly kind: 'malformed'; readonly output: unknown }): QuoteProposer {
  return {
    propose(_input, signal) {
      if (fault.kind === 'malformed') return Promise.resolve(fault.output);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    },
  };
}
