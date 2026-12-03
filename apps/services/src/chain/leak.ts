import { canonicalValue, invoiceFields, type FieldName, type Invoice } from '@euthyna/shared';
import { stringToHex } from 'viem';

// Searches a published artefact (calldata, a decoded call, an audit bundle) for strings that must
// not appear in it. Each needle is looked for as text and as its UTF-8 bytes in hex, case-insensitively,
// because calldata carries bytes, not text.

export interface Needle {
  readonly label: string;
  readonly text: string;
}

export interface Hit {
  readonly label: string;
  readonly form: 'text' | 'hex';
}

/** The nine canonical invoice values, labelled by field name. */
export function invoiceValueNeedles(invoice: Invoice): Needle[] {
  return invoiceFields.map((f) => ({ label: `value of ${f}`, text: canonicalValue(invoice, f) }));
}

export function fieldNameNeedles(names: readonly FieldName[] = invoiceFields): Needle[] {
  return names.map((n) => ({ label: `field name ${n}`, text: n }));
}

export function saltNeedles(salts: Readonly<Record<string, string>>): Needle[] {
  return Object.entries(salts).map(([field, salt]) => ({ label: `value salt of ${field}`, text: salt.slice(2) }));
}

export const VERDICT_NEEDLES: Needle[] = [
  { label: 'verdict word MATCH', text: 'MATCH' },
  { label: 'verdict word MISMATCH', text: 'MISMATCH' },
];

export function findLeaks(haystack: string, needles: readonly Needle[]): Hit[] {
  const lower = haystack.toLowerCase();
  const hits: Hit[] = [];
  for (const n of needles) {
    if (n.text.length === 0) continue;
    if (lower.includes(n.text.toLowerCase())) hits.push({ label: n.label, form: 'text' });
    else if (lower.includes(stringToHex(n.text).slice(2).toLowerCase())) hits.push({ label: n.label, form: 'hex' });
  }
  return hits;
}
