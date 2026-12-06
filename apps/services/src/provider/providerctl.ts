// providerctl: provider administration, run inside a provider container as its own user.
//
//   providerctl set-policy < policy.json   replaces the quote policy; the next /quote uses it
//   providerctl show-policy                prints the current quote policy
//   providerctl check-count                prints how many checks this provider has run
//   providerctl deliveries <orderId>       prints this provider's stored deliveries and results for
//                                          the order, as test tooling: the output carries the delivered
//                                          values and salts, so pipe it into `bankctl scan`, never a log
//   providerctl resign-tamper < bundle.json  test tooling: rewrites the verdict of an audit bundle quoted on by
//                                          this provider, with a fresh resultOutcomeSalt, and re-signs the
//                                          VerificationResult with this provider's key; prints the bundle

import type { DatabaseSync } from 'node:sqlite';
import { parseStrictJson, StrictJsonError } from '../chain/strict-json.ts';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MATCH, MISMATCH, outcomeCommit } from '@euthyna/shared';
import { bytesToHex, isAddressEqual } from 'viem';
import { clockFromEnv } from '../clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../config.ts';
import { parseSigned, signedToWire, signRecord } from '../records/wire.ts';
import { parseRole, storePath } from '../roles.ts';
import { openStore } from '../store.ts';
import { parseQuotePolicy, setQuotePolicy } from './service.ts';
import { checkCount, migrateProviderStore, readQuotePolicy } from './store.ts';

const role = parseRole(process.env.SERVICE_ROLE);
if (role !== 'provider-alpha' && role !== 'provider-beta') {
  console.error('providerctl runs only in a provider container');
  process.exit(2);
}
const command = process.argv[2];
if (command !== 'set-policy' && command !== 'show-policy' && command !== 'check-count' && command !== 'deliveries' && command !== 'resign-tamper') {
  console.error('usage: providerctl set-policy < policy.json | show-policy | check-count | deliveries <orderId> | resign-tamper < bundle.json');
  process.exit(2);
}
const orderId = (process.argv[3] ?? '').toLowerCase();
if (command === 'deliveries' && !/^0x[0-9a-f]{64}$/.test(orderId)) {
  console.error('providerctl: deliveries needs an order id');
  process.exit(1);
}

/**
 * Standard input read by parseStrictJson. A refusal is a fixed message naming the kind of fault (a
 * member held twice, an inexact number, or text that is not JSON) and never quotes the input.
 */
function stdinJson(): unknown {
  try {
    return parseStrictJson(readFileSync(0, 'utf8'));
  } catch (err) {
    if (err instanceof StrictJsonError && err.kind !== 'malformed') throw err;
    throw new Error('the input is not JSON');
  }
}

if (command === 'resign-tamper') {
  try {
    const name = role === 'provider-alpha' ? 'alpha' : 'beta';
    const identity = loadPinned(process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json').providers[name];
    const key = keyFromEnv('PROVIDER_SIGNER_PRIVATE_KEY', identity.signer);
    const bundle = stdinJson() as {
      records: { result: unknown; [k: string]: unknown };
      openings: { result: { verdictCode: number; resultOutcomeSalt: string }; [k: string]: unknown };
    };
    const quote = parseSigned('QuoteEnvelope', bundle.records[name]);
    if (!isAddressEqual(quote.message.providerSigner, identity.signer)) throw new Error(`the bundle carries no quote from ${name}`);
    const result = parseSigned('VerificationResult', bundle.records.result);
    const verdictCode = bundle.openings.result.verdictCode === MATCH ? MISMATCH : MATCH;
    const resultOutcomeSalt = bytesToHex(randomBytes(32));
    const message = { ...result.message, outcomeCommit: outcomeCommit(result.message.orderId, resultOutcomeSalt, verdictCode) };
    bundle.records.result = signedToWire('VerificationResult', signRecord(domainFromEnv(), 'VerificationResult', message, key));
    bundle.openings.result = { verdictCode, resultOutcomeSalt };
    console.log(JSON.stringify(bundle, null, 2));
  } catch {
    console.error('providerctl: bundle refused');
    process.exit(1);
  }
} else {
  let db: DatabaseSync | undefined;
  try {
    // The policy, the clock and the input are checked before the store is opened, so a refusal leaves
    // no provider store behind.
    const policy = command === 'set-policy' ? stdinJson() : undefined;
    const now = command === 'set-policy' ? clockFromEnv().nowSeconds() : undefined;
    if (command === 'set-policy') parseQuotePolicy(policy, now);
    db = openStore(storePath(process.env.DATA_DIR ?? '/data', role));
    migrateProviderStore(db);
    switch (command) {
      case 'set-policy':
        setQuotePolicy(db, policy, now);
        console.log(JSON.stringify(readQuotePolicy(db)));
        break;
      case 'show-policy': {
        console.log(JSON.stringify(readQuotePolicy(db) ?? null));
        break;
      }
      case 'check-count':
        console.log(JSON.stringify({ checks: checkCount(db).toString() }));
        break;
      case 'deliveries': {
        const rows = db.prepare('SELECT delivery_id, fields_json FROM deliveries WHERE order_id = ?').all(orderId) as Array<{ delivery_id: string; fields_json: string }>;
        const resultByDelivery = db.prepare('SELECT 1 FROM results WHERE delivery_id = ?');
        const results = rows.filter((r) => resultByDelivery.get(r.delivery_id) !== undefined).length;
        console.log(JSON.stringify({ deliveries: rows.map((r) => parseStrictJson(r.fields_json)), results }));
        break;
      }
    }
  } catch (err) {
    console.error(`providerctl: ${(err as Error).message}`);
    process.exit(1);
  } finally {
    db?.close();
  }
}
