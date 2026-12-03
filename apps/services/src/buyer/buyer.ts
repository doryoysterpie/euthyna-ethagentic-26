// The buyer agent's command, run inside the buyer-agent container as its own user:
//   node src/buyer/buyer.ts run-order <orderId>
// Runs the buyer's side of one order and prints the outcome as JSON on stdout: on success the
// winner, the bank-side status and the audit bundle; otherwise NO_ELIGIBLE_PROVIDER and the rationale.

import type { Hex } from 'viem';
import { clockFromEnv } from '../clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../config.ts';
import { parseRole } from '../roles.ts';
import { runOrder } from './flow.ts';

if (parseRole(process.env.SERVICE_ROLE) !== 'buyer-agent') {
  console.error('the buyer command runs only in the buyer-agent container');
  process.exit(2);
}
const [command, orderId] = process.argv.slice(2);
if (command !== 'run-order' || orderId === undefined || !/^0x[0-9a-fA-F]{64}$/.test(orderId)) {
  console.error('usage: buyer.ts run-order <orderId>');
  process.exit(2);
}

const pinned = loadPinned(process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json');
try {
  const outcome = await runOrder(
    {
      domain: domainFromEnv(),
      clock: clockFromEnv(),
      pinned,
      buyerKey: keyFromEnv('BUYER_AGENT_PRIVATE_KEY', pinned.buyerAgent),
      vaultUrl: process.env.VAULT_URL ?? 'http://vault-release:8080',
      providerUrls: {
        alpha: process.env.PROVIDER_ALPHA_URL ?? 'http://provider-alpha:8080',
        beta: process.env.PROVIDER_BETA_URL ?? 'http://provider-beta:8080',
      },
    },
    orderId as Hex,
  );
  console.log(JSON.stringify(outcome));
} catch (err) {
  console.error(`buyer: ${(err as Error).message}`);
  process.exit(1);
}
