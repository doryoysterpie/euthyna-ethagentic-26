// The leak scanner finds each invoice value, and each leaf inside a structured value, planted as
// text and as its UTF-8 bytes in hex, and finds nothing in text that holds none of them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { stringToHex } from 'viem';
import { findLeaks, invoiceValueNeedles, MIN_LEAF_CHARS } from '../src/chain/leak.ts';
import { parseInvoice } from '../src/vault/orders.ts';

const invoice = parseInvoice(JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'scenarios', 'invoice.json'), 'utf8')));
const needles = invoiceValueNeedles(invoice);
const filler = `0x${'ab'.repeat(64)}`;

test('each line item leaf of at least MIN_LEAF_CHARS characters is a needle of its own', () => {
  const item = invoice.line_items[0] as Record<string, unknown>;
  for (const leaf of [String(item.description), String(item.unit_price), String(item.quantity)]) {
    const found = needles.some((n) => n.text === leaf && n.label.startsWith('value of line_items['));
    assert.equal(found, leaf.length >= MIN_LEAF_CHARS, `line item leaf of ${leaf.length} characters`);
  }
});

test('every needle planted alone, as text or as hex, is found under its own label', () => {
  assert.ok(needles.length > 9, 'only the nine whole values are needles');
  for (const n of needles) {
    assert.deepEqual(findLeaks(`${filler}${n.text}${filler}`, [n]), [{ label: n.label, form: 'text' }], `${n.label} as text`);
    assert.deepEqual(findLeaks(`${filler}${stringToHex(n.text).slice(2)}${filler}`, [n]), [{ label: n.label, form: 'hex' }], `${n.label} as hex`);
  }
});

test('text that holds none of the values gives no hit', () => {
  assert.deepEqual(findLeaks(filler, needles), []);
});
