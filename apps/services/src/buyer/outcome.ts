import { fallbackCauses } from './model.ts';
import { invoiceFields } from '@euthyna/shared';
import { parseSigned } from '../records/wire.ts';
import { BANK_STATUS_FOR_VERDICT } from './checks.ts';
import type { BuyerOutcome } from './flow.ts';

// The buyer's answer, read by the order runner on the host, checked for its full shape before any of
// its fields is used, printed or written: an outcome from the fixed set; for SETTLEABLE, a winner, a
// bank status from the fixed set equal to the status the opened verdict calls for, and an audit
// bundle holding exactly the eight signed records (each parsed as its record type), the four
// openings, the signing domain and the rationale. Nothing else may be present. A failure names the
// part that failed, never a value.

export class OutcomeShapeError extends Error {
  readonly part: string;
  constructor(part: string) {
    super(`the answer is not a valid outcome (${part})`);
    this.part = part;
  }
}

function fail(part: string): never {
  throw new OutcomeShapeError(part);
}

function exactly(value: unknown, keys: readonly string[], part: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(part);
  const o = value as Record<string, unknown>;
  const have = Object.keys(o).sort();
  const want = [...keys].sort();
  if (have.length !== want.length || have.some((k, i) => k !== want[i])) fail(part);
  return o;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

function salt(value: unknown, part: string): void {
  if (typeof value !== 'string' || !HEX32.test(value)) fail(part);
}

function names(value: unknown, part: string): void {
  if (!Array.isArray(value) || !value.every((n) => (invoiceFields as readonly unknown[]).includes(n)) || new Set(value).size !== value.length) fail(part);
}

const RECORDS = {
  mandate: 'Mandate',
  alpha: 'QuoteEnvelope',
  beta: 'QuoteEnvelope',
  acceptance: 'OrderAcceptance',
  releaseRequest: 'ReleaseRequest',
  deliveryAck: 'DeliveryAck',
  releaseReceipt: 'ReleaseReceipt',
  result: 'VerificationResult',
} as const;

type Halt = Extract<BuyerOutcome, { outcome: 'NO_ELIGIBLE_PROVIDER' }>;
type ParsedOutcome = (Omit<Extract<BuyerOutcome, { outcome: 'SETTLEABLE' }>, 'decision'> & Partial<Pick<BuyerOutcome, 'decision'>>) |
  (Omit<Halt, 'outboundBefore' | 'outboundAfter' | 'decision'> & Partial<Pick<Halt, 'outboundBefore' | 'outboundAfter' | 'decision'>>);

function counts(o: Record<string, unknown>, part: string): void {
  for (const n of [o.outboundBefore, o.outboundAfter]) {
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) fail(part);
  }
}

export function parseBuyerOutcome(value: unknown): ParsedOutcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('outcome');
  const input = value as Record<string, unknown>;
  const optional: string[] = [];
  if ('responses' in input) {
    if (!Array.isArray(input.responses) || !input.responses.every((s) => typeof s === 'string')) fail('responses');
    optional.push('responses');
  }
  if (input.outcome === 'NO_ELIGIBLE_PROVIDER' && ('outboundBefore' in input || 'outboundAfter' in input)) {
    counts(input, 'outcome');
    optional.push('outboundBefore', 'outboundAfter');
  }
  if (input.outcome === 'SETTLEABLE' && 'refusal' in input) {
    const r = exactly(input.refusal, ['fields', 'status', 'code', 'outboundBefore', 'outboundAfter'], 'refusal');
    names(r.fields, 'refusal');
    counts(r, 'refusal');
    if (r.status !== 403 || r.code !== 'FIELD_NOT_PERMITTED') fail('refusal');
    optional.push('refusal');
  }
  if ('decision' in input) {
    const d = input.decision;
    if (typeof d !== 'object' || d === null || Array.isArray(d)) fail('decision');
    const decision = exactly(d, ['source', ...('model' in d ? ['model'] : []), ...('detail' in d ? ['detail'] : [])], 'decision');
    if (decision.source !== 'rule' && decision.source !== 'model') fail('decision');
    if (decision.source === 'model' && decision.model !== 'used') fail('decision');
    if (decision.source === 'rule' && 'model' in decision && !Object.hasOwn(fallbackCauses, String(decision.model))) fail('decision');
    if ('detail' in decision && typeof decision.detail !== 'string') fail('decision');
    optional.push('decision');
  }
  const kind = input.outcome;
  if (kind === 'NO_ELIGIBLE_PROVIDER') {
    const o = exactly(value, ['outcome', 'decisionRationale', ...optional], 'outcome');
    if (typeof o.decisionRationale !== 'string') fail('decisionRationale');
    return input as ParsedOutcome & { outcome: 'NO_ELIGIBLE_PROVIDER' };
  }
  if (kind !== 'SETTLEABLE') fail('outcome');
  const o = exactly(value, ['outcome', 'winner', 'bankStatus', 'bundle', ...optional], 'outcome');
  if (o.winner !== 'alpha' && o.winner !== 'beta') fail('winner');
  const bundle = exactly(o.bundle, ['records', 'openings', 'domain', 'decisionRationale'], 'bundle');
  const records = exactly(bundle.records, Object.keys(RECORDS), 'bundle.records');
  for (const [key, name] of Object.entries(RECORDS)) {
    exactly(records[key], ['message', 'signature'], `bundle.records.${key}`);
    try {
      parseSigned(name, records[key]);
    } catch {
      fail(`bundle.records.${key}`);
    }
  }
  const openings = exactly(bundle.openings, ['mandate', 'alpha', 'beta', 'result'], 'bundle.openings');
  const m = exactly(openings.mandate, ['allowedNames', 'mandatePolicySalt'], 'bundle.openings.mandate');
  names(m.allowedNames, 'bundle.openings.mandate.allowedNames');
  salt(m.mandatePolicySalt, 'bundle.openings.mandate.mandatePolicySalt');
  for (const p of ['alpha', 'beta'] as const) {
    const q = exactly(openings[p], ['requiredNames', 'quoteFieldsSalt'], `bundle.openings.${p}`);
    names(q.requiredNames, `bundle.openings.${p}.requiredNames`);
    salt(q.quoteFieldsSalt, `bundle.openings.${p}.quoteFieldsSalt`);
  }
  const r = exactly(openings.result, ['verdictCode', 'resultOutcomeSalt'], 'bundle.openings.result');
  if (r.verdictCode !== 1 && r.verdictCode !== 2) fail('bundle.openings.result.verdictCode');
  salt(r.resultOutcomeSalt, 'bundle.openings.result.resultOutcomeSalt');
  const d = exactly(bundle.domain, ['name', 'version', 'chainId', 'verifyingContract'], 'bundle.domain');
  if (d.name !== 'SettlementVault' || d.version !== '1' || typeof d.chainId !== 'number' || !Number.isSafeInteger(d.chainId) || d.chainId <= 0) fail('bundle.domain');
  if (typeof d.verifyingContract !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(d.verifyingContract)) fail('bundle.domain.verifyingContract');
  if (typeof bundle.decisionRationale !== 'string') fail('bundle.decisionRationale');
  if (o.bankStatus !== BANK_STATUS_FOR_VERDICT[r.verdictCode as 1 | 2]) fail('bankStatus');
  return value as BuyerOutcome & { outcome: 'SETTLEABLE' };
}
