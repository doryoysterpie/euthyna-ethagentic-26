// providerctl: provider administration, run inside a provider container as its own user.
//
//   providerctl set-policy < policy.json   replaces the quote policy; the next /quote uses it
//   providerctl show-policy                prints the current quote policy
//   providerctl check-count                prints how many checks this provider has run

import type { DatabaseSync } from 'node:sqlite';
import { parseStrictJson, StrictJsonError } from '../chain/strict-json.ts';
import { clockFromEnv } from '../clock.ts';
import { parseRole, storePath } from '../roles.ts';
import { openStore } from '../store.ts';
import { readFileSync } from 'node:fs';
import { parseQuotePolicy, setQuotePolicy } from './service.ts';
import { checkCount, migrateProviderStore, readQuotePolicy } from './store.ts';

const role = parseRole(process.env.SERVICE_ROLE);
if (role !== 'provider-alpha' && role !== 'provider-beta') {
  console.error('providerctl runs only in a provider container');
  process.exit(2);
}
const command = process.argv[2];
if (command !== 'set-policy' && command !== 'show-policy' && command !== 'check-count') {
  console.error('usage: providerctl set-policy < policy.json | show-policy | check-count');
  process.exit(2);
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
      // The stored policy is printed only once the policy parser has read it.
      const stored = readQuotePolicy<unknown>(db);
      if (stored !== undefined) parseQuotePolicy(stored);
      console.log(JSON.stringify(stored ?? null));
      break;
    }
    case 'check-count':
      console.log(JSON.stringify({ checks: checkCount(db).toString() }));
      break;
  }
} catch (err) {
  console.error(`providerctl: ${(err as Error).message}`);
  process.exit(1);
} finally {
  db?.close();
}
