// The buyer agent's command, run inside the buyer-agent container as its own user:
//   node src/buyer/buyer.ts run-order <orderId> [--first-request name,name] [--keep-responses]
// Runs the buyer's side of one order and prints the outcome as JSON on stdout: on success the
// winner, the bank-side status and the audit bundle; otherwise NO_ELIGIBLE_PROVIDER and the rationale.
// The release body is stored in the buyer's own store before it is sent; a second run for the same
// order sends the stored bytes.

import { parseArgs } from 'node:util';
import type { FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { clockFromEnv } from '../clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../config.ts';
import { parseRole, storePath } from '../roles.ts';
import { openStore } from '../store.ts';
import { deterministicProposer, faultyProposer } from './model.ts';
import { runOrder } from './flow.ts';
import { migrateBuyerStore } from './release-store.ts';

if (parseRole(process.env.SERVICE_ROLE) !== 'buyer-agent') {
  console.error('the buyer command runs only in the buyer-agent container');
  process.exit(2);
}
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'first-request': { type: 'string' }, 'keep-responses': { type: 'boolean', default: false } },
});
const [command, orderId] = positionals;
if (command !== 'run-order' || orderId === undefined || !/^0x[0-9a-fA-F]{64}$/.test(orderId)) {
  console.error('usage: buyer.ts run-order <orderId> [--first-request name,name] [--keep-responses]');
  process.exit(2);
}
const firstRequestFields = flags['first-request']?.split(',') as FieldName[] | undefined;

const stub = process.env.BUYER_MODEL_STUB;
if (stub !== undefined && !['lowest-fee', 'alpha', 'beta', 'fail'].includes(stub)) {
  console.error('invalid buyer model stub');
  process.exit(2);
}

try {
  // Every value of configuration is checked before the store is opened, so a refusal leaves no
  // buyer store behind.
  const pinned = loadPinned(process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json');
  const domain = domainFromEnv();
  const clock = clockFromEnv();
  const buyerKey = keyFromEnv('BUYER_AGENT_PRIVATE_KEY', pinned.buyerAgent);
  const store = openStore(storePath(process.env.DATA_DIR ?? '/data', 'buyer-agent'));
  migrateBuyerStore(store);
  const outcome = await runOrder(
    {
      domain,
      clock,
      pinned,
      buyerKey,
      vaultUrl: process.env.VAULT_URL ?? 'http://vault-release:8080',
      providerUrls: {
        alpha: process.env.PROVIDER_ALPHA_URL ?? 'http://provider-alpha:8080',
        beta: process.env.PROVIDER_BETA_URL ?? 'http://provider-beta:8080',
      },
      store,
      ...(stub === undefined ? {} : { proposer: stub === 'fail' ? faultyProposer({ kind: 'malformed', output: null }) : deterministicProposer(stub) }),
    },
    orderId as Hex,
    { ...(firstRequestFields === undefined ? {} : { firstRequestFields }), keepResponses: flags['keep-responses'] },
  );
  console.log(JSON.stringify(outcome));
} catch (err) {
  console.error(`buyer: ${(err as Error).message}`);
  process.exit(1);
}
