// providerctl: provider administration, run inside a provider container as its own user.
//
//   providerctl set-policy < policy.json   replaces the quote policy; the next /quote uses it
//   providerctl show-policy                prints the current quote policy
//   providerctl check-count                prints how many checks this provider has run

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
    default:
      console.error('usage: providerctl set-policy < policy.json | show-policy | check-count');
      process.exit(2);
  }
} catch (err) {
  console.error(`providerctl: ${(err as Error).message}`);
  process.exit(1);
} finally {
  db.close();
}
