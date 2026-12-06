import type { FieldName } from '@euthyna/shared';

// The rule-based buyer: a quote is compliant when its fee is within the mandate's maximum fee and
// every field it requires is allowed by the mandate. Among compliant quotes the lowest fee wins;
// equal fees go to the provider named first. The rationale is unsigned commentary for the bundle.

export interface Candidate<P extends string = string> {
  readonly provider: P;
  readonly fee: bigint;
  readonly requiredFields: readonly FieldName[];
}

export interface Decision<P extends string = string> {
  readonly winner: Candidate<P> | undefined;
  readonly rationale: string;
}

export function chooseQuote<P extends string>(
  terms: { readonly maxFee: bigint; readonly allowedFields: readonly FieldName[] },
  candidates: readonly Candidate<P>[],
): Decision<P> {
  const reasons: string[] = [];
  const compliant: Candidate<P>[] = [];
  for (const c of candidates) {
    const disallowed = c.requiredFields.filter((n) => !terms.allowedFields.includes(n));
    if (c.fee > terms.maxFee) {
      reasons.push(`${c.provider}: rejected, fee ${c.fee} above the maximum fee ${terms.maxFee}`);
    } else if (disallowed.length > 0) {
      reasons.push(`${c.provider}: rejected, requires ${c.requiredFields.length} fields, ${disallowed.length} not allowed`);
    } else {
      reasons.push(`${c.provider}: compliant, fee ${c.fee}`);
      compliant.push(c);
    }
  }
  let winner: Candidate<P> | undefined;
  for (const c of compliant) if (winner === undefined || c.fee < winner.fee) winner = c;
  reasons.push(winner === undefined ? 'no compliant quote: NO_ELIGIBLE_PROVIDER' : `selected ${winner.provider}, lowest compliant fee ${winner.fee}`);
  return { winner, rationale: reasons.join('; ') };
}
