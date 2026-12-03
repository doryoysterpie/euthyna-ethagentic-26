// bankctl: order administration, run only inside the vault-release container as vaultsvc.
//
//   bankctl set-policy   < policy.json    writes the bank policy file (mode 0600)
//   bankctl create-order < invoice.json   signs a Mandate for the invoice and stores the order
//
// It is a command, not an HTTP route, so no caller over the network can cause a Mandate to be signed.
// Output carries the order id and the Mandate digest only.

import { readFileSync, writeFileSync } from 'node:fs';
import { clockFromEnv } from '../clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../config.ts';
import { storePath } from '../roles.ts';
import { openStore } from '../store.ts';
import { createOrder, parseBankPolicy, parseInvoice } from './orders.ts';
import { migrateVaultStore } from './schema.ts';

const dataRoot = process.env.DATA_DIR ?? '/data';
const policyFile = process.env.BANK_POLICY_FILE ?? `${dataRoot}/vault/bank-policy.json`;
const addressesFile = process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json';

function stdinJson(): unknown {
  return JSON.parse(readFileSync(0, 'utf8'));
}

function main(command: string | undefined): void {
  switch (command) {
    case 'set-policy': {
      const raw = stdinJson();
      parseBankPolicy(raw);
      writeFileSync(policyFile, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
      console.log(JSON.stringify({ policyFile }));
      return;
    }
    case 'create-order': {
      const policy = parseBankPolicy(JSON.parse(readFileSync(policyFile, 'utf8')));
      const invoice = parseInvoice(stdinJson());
      const pinned = loadPinned(addressesFile);
      const db = openStore(storePath(dataRoot, 'vault-release'));
      migrateVaultStore(db);
      const created = createOrder(
        {
          db,
          clock: clockFromEnv(),
          domain: domainFromEnv(),
          buyerAgent: pinned.buyerAgent,
          bankKey: keyFromEnv('BANK_AUTHORITY_PRIVATE_KEY', pinned.bankAuthority),
        },
        policy,
        invoice,
      );
      db.close();
      console.log(JSON.stringify(created));
      return;
    }
    default:
      console.error('usage: bankctl set-policy < policy.json | bankctl create-order < invoice.json');
      process.exit(2);
  }
}

try {
  main(process.argv[2]);
} catch (err) {
  console.error(`bankctl: ${(err as Error).message}`);
  process.exit(1);
}
