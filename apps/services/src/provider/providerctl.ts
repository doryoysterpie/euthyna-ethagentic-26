// providerctl: provider administration, run inside a provider container as its own user.
//
//   providerctl set-policy < policy.json   replaces the quote policy; the next /quote uses it
//   providerctl show-policy                prints the current quote policy
//   providerctl check-count                prints how many checks this provider has run
//   providerctl deliveries <orderId>       prints this provider's stored deliveries and results for
//                                          the order, as test tooling: the output carries the delivered
//                                          values and salts, so pipe it into `bankctl scan`, never a log

import { clockFromEnv } from '../clock.ts';
import { parseRole, storePath } from '../roles.ts';
import { openStore } from '../store.ts';
import { readFileSync } from 'node:fs';
import { setQuotePolicy } from './service.ts';
import { checkCount, migrateProviderStore, readQuotePolicy } from './store.ts';

const role = parseRole(process.env.SERVICE_ROLE);
if (role !== 'provider-alpha' && role !== 'provider-beta') {
  console.error('providerctl runs only in a provider container');
  process.exit(2);
}
const orderId = (process.argv[3] ?? '').toLowerCase();
if (process.argv[2] === 'deliveries' && !/^0x[0-9a-f]{64}$/.test(orderId)) {
  console.error('providerctl: deliveries needs an order id');
  process.exit(1);
}
const db = openStore(storePath(process.env.DATA_DIR ?? '/data', role));
migrateProviderStore(db);

try {
  switch (process.argv[2]) {
    case 'set-policy':
      setQuotePolicy(db, JSON.parse(readFileSync(0, 'utf8')), clockFromEnv().nowSeconds());
      console.log(JSON.stringify(readQuotePolicy(db)));
      break;
    case 'show-policy':
      console.log(JSON.stringify(readQuotePolicy(db) ?? null));
      break;
    case 'check-count':
      console.log(JSON.stringify({ checks: checkCount(db).toString() }));
      break;
    case 'deliveries': {
      const rows = db.prepare('SELECT delivery_id, fields_json FROM deliveries WHERE order_id = ?').all(orderId) as Array<{ delivery_id: string; fields_json: string }>;
      const results = rows.filter((r) => db.prepare('SELECT 1 FROM results WHERE delivery_id = ?').get(r.delivery_id) !== undefined).length;
      console.log(JSON.stringify({ deliveries: rows.map((r) => JSON.parse(r.fields_json) as unknown), results }));
      break;
    }
    default:
      console.error('usage: providerctl set-policy < policy.json | show-policy | check-count | deliveries <orderId>');
      process.exit(2);
  }
} catch (err) {
  console.error(`providerctl: ${(err as Error).message}`);
  process.exit(1);
} finally {
  db.close();
}
