import { canonicalValue, invoiceFields, type FieldName, type Invoice } from '@euthyna/shared';
import { stringToHex } from 'viem';

// Searches a published artefact (calldata, a decoded call, an audit bundle) for strings that must
// not appear in it. Each needle is looked for, case-insensitively, in four forms: as text, as its
// JSON-escaped text (a value holding a quotation mark or a backslash appears escaped inside JSON), and
// as the UTF-8 bytes of each in hex, because calldata carries bytes, not text. Every leaf of an
// invoice is a needle: strings, numbers and Booleans alike. A leaf too short to be looked for without
// matching unrelated text cannot be scanned, and an invoice holding one is refused (UnscannableInvoice)
// rather than scanned in part.

export interface Needle {
  readonly label: string;
  readonly text: string;
}

export interface Hit {
  readonly label: string;
  readonly form: 'text' | 'escaped' | 'hex' | 'escaped-hex';
}

/** The fewest characters a leaf's text may have and still be looked for on its own. */
export const MIN_LEAF_CHARS = 4;

/**
 * Every leaf under `value`, with its text: a string as itself, a number, Boolean or null as JSON
 * writes it. A leaf is labelled by its position only, an array element by its index and an object
 * entry by its index among the object's entries, so a label never carries a key from the input.
 */
function leaves(value: unknown, path: string): { label: string; text: string; kind: string }[] {
  if (typeof value === 'string') return [{ label: path, text: value, kind: 'string' }];
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return [{ label: path, text: JSON.stringify(value), kind: value === null ? 'null' : typeof value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${path}[${i}]`));
  if (typeof value === 'object') return Object.values(value as object).flatMap((v, i) => leaves(v, `${path} entry ${i}`));
  return [];
}

export class UnscannableInvoice extends Error {
  readonly labels: readonly string[];
  constructor(labels: readonly string[]) {
    super(`the invoice holds ${labels.length} value(s) too short to scan for: ${labels.join(', ')}`);
    this.labels = labels;
  }
}

/**
 * The leaves no scan can find without false hits, by label: a Boolean or null (its text, such as
 * true, is written by every record), or a leaf whose text is shorter than MIN_LEAF_CHARS.
 */
export function unscannableLeaves(invoice: Invoice): string[] {
  return invoiceFields
    .flatMap((f) => leaves(invoice[f], `value of ${f}`))
    .filter((l) => l.kind === 'boolean' || l.kind === 'null' || l.text.length < MIN_LEAF_CHARS)
    .map((l) => l.label);
}

/**
 * The nine canonical invoice values, labelled by field name, and every leaf inside a structured value
 * (each line item's description, quantity and unit price, whatever its type). Throws UnscannableInvoice
 * when any leaf cannot be scanned.
 */
export function invoiceValueNeedles(invoice: Invoice): Needle[] {
  const unscannable = unscannableLeaves(invoice);
  if (unscannable.length > 0) throw new UnscannableInvoice(unscannable);
  const whole = invoiceFields.map((f) => ({ label: `value of ${f}`, text: canonicalValue(invoice, f) }));
  const parts = leaves(invoice.line_items, 'value of line_items').map(({ label, text }) => ({ label, text }));
  return [...whole, ...parts];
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
    const escaped = JSON.stringify(n.text).slice(1, -1);
    const forms: [Hit['form'], string][] = [
      ['text', n.text],
      ['escaped', escaped],
      ['hex', stringToHex(n.text).slice(2)],
      ['escaped-hex', stringToHex(escaped).slice(2)],
    ];
    const found = forms.find(([, f]) => lower.includes(f.toLowerCase()));
    if (found !== undefined) hits.push({ label: n.label, form: found[0] });
  }
  return hits;
}
