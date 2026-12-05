// The leak scanner looks for every leaf of an invoice, strings, numbers and Booleans alike, as text,
// as JSON-escaped text and as the hex of each; it refuses an invoice holding a leaf too short to scan
// for; and it finds nothing in text that holds none of the values.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { Invoice } from '@euthyna/shared';
import { stringToHex } from 'viem';
import { findLeaks, invoiceValueNeedles, UnscannableInvoice, unscannableLeaves } from '../src/chain/leak.ts';
import { parseInvoice } from '../src/vault/orders.ts';

const raw = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'scenarios', 'invoice.json'), 'utf8')) as Record<string, unknown>;
const invoice = parseInvoice(raw);
const filler = `0x${'ab'.repeat(64)}`;
const withItem = (item: Record<string, unknown>): Invoice => parseInvoice({ ...raw, line_items: [item] });
const hex = (t: string) => stringToHex(t).slice(2);

test('every line item leaf, whatever its type, is a needle of its own', () => {
  const needles = invoiceValueNeedles(withItem({ description: 'Refrigerated pallet haul', quantity: 1200, unit_price: '6150.25' }));
  for (const [entry, text] of [[0, 'Refrigerated pallet haul'], [1, '1200'], [2, '6150.25']] as const) {
    assert.ok(needles.some((n) => n.label === `value of line_items[0] entry ${entry}` && n.text === text), `line item entry ${entry}`);
  }
});

test('every needle planted alone is found under its own label as text, as JSON-escaped text, and as the hex of each', () => {
  const needles = invoiceValueNeedles(invoice);
  assert.ok(needles.length > 9, 'only the nine whole values are needles');
  for (const n of needles) {
    const escaped = JSON.stringify(n.text).slice(1, -1);
    assert.equal(findLeaks(`${filler}${n.text}${filler}`, [n]).length, 1, `${n.label} as text`);
    assert.equal(findLeaks(`${filler}${escaped}${filler}`, [n]).length, 1, `${n.label} escaped`);
    assert.equal(findLeaks(`${filler}${hex(n.text)}${filler}`, [n]).length, 1, `${n.label} as hex`);
    assert.equal(findLeaks(`${filler}${hex(escaped)}${filler}`, [n]).length, 1, `${n.label} escaped, as hex`);
  }
});

test('a value holding quotation marks is found inside JSON, where it is escaped, as text and as hex', () => {
  const quoted = parseInvoice({ ...raw, vendor_name: 'The "Northgate" Freight Co' });
  const needles = invoiceValueNeedles(quoted);
  const json = JSON.stringify({ decisionRationale: quoted.vendor_name });
  assert.deepEqual(findLeaks(json, needles), [{ label: 'value of vendor_name', form: 'escaped' }]);
  assert.deepEqual(findLeaks(`0x${hex(json)}`, needles), [{ label: 'value of vendor_name', form: 'escaped-hex' }]);
});

test('a number leaf is found as text and as hex', () => {
  const needles = invoiceValueNeedles(withItem({ description: 'Refrigerated pallet haul', quantity: 1200, unit_price: '6150.25' }));
  const q = needles.filter((n) => n.label === 'value of line_items[0] entry 1');
  assert.deepEqual(findLeaks(`${filler}1200${filler}`, q), [{ label: 'value of line_items[0] entry 1', form: 'text' }]);
  assert.deepEqual(findLeaks(`${filler}${hex('1200')}${filler}`, q), [{ label: 'value of line_items[0] entry 1', form: 'hex' }]);
});

for (const [what, item, label] of [
  ['a one-digit quantity', { description: 'Refrigerated pallet haul', quantity: 3, unit_price: '6150.25' }, 'value of line_items[0] entry 1'],
  ['a Boolean leaf', { description: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: '6150.25', hazardous: false }, 'value of line_items[0] entry 3'],
  ['a true Boolean leaf', { description: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: '6150.25', insured: true }, 'value of line_items[0] entry 3'],
  ['a null leaf', { description: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: null }, 'value of line_items[0] entry 2'],
  ['a three-character string', { description: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: '6.5' }, 'value of line_items[0] entry 2'],
  ['a short value under a key that is an invoice value', { 'Harbourline Cartage Ltd': 'x', description: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: '6150.25' }, 'value of line_items[0] entry 0'],
] as const) {
  test(`an invoice holding ${what} is refused as unscannable, naming the leaf and not its value`, () => {
    const bad = withItem(item as Record<string, unknown>);
    assert.deepEqual(unscannableLeaves(bad), [label]);
    assert.throws(() => invoiceValueNeedles(bad), (err: unknown) => err instanceof UnscannableInvoice && err.labels.length === 1 && err.labels[0] === label);
  });
}

test('no needle label and no refusal message carries a key taken from the invoice', () => {
  const key = 'Harbourline Cartage Ltd';
  const keyed = withItem({ [key]: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: '6150.25' });
  const needles = invoiceValueNeedles(keyed);
  // The value under the key is itself a needle, so the labels checked include that entry's.
  assert.ok(needles.some((n) => n.text === 'Refrigerated pallet haul'), 'the keyed entry gives no needle');
  assert.ok(needles.every((n) => !n.label.includes(key)));
  const short = withItem({ [key]: 'x', quantity: '3 pallets', unit_price: '6150.25' });
  assert.throws(() => invoiceValueNeedles(short), (err: unknown) => err instanceof UnscannableInvoice && !err.message.includes(key));
});

test('the scenario invoice is scannable, and text that holds none of its values gives no hit', () => {
  assert.deepEqual(unscannableLeaves(invoice), []);
  assert.deepEqual(findLeaks(filler, invoiceValueNeedles(invoice)), []);
});
