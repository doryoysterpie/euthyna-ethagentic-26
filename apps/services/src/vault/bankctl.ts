// bankctl: order administration, run only inside the vault-release container as vaultsvc.
//
//   bankctl set-policy   < policy.json    replaces the bank policy file (mode 0600) atomically
//   bankctl show-policy                   prints the bank policy file's policy, or null when there is none
//   bankctl create-order < invoice.json   signs a Mandate for the invoice and stores the order
//
// Output carries the order id and the Mandate digest only.

import { existsSync, readFileSync } from 'node:fs';
import { clockFromEnv } from '../clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../config.ts';
import { writeFileAtomic } from '../files.ts';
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
      writeFileAtomic(policyFile, `${JSON.stringify(raw, null, 2)}\n`);
      console.log(JSON.stringify({ policyFile }));
      return;
    }
    case 'show-policy': {
      if (!existsSync(policyFile)) {
        console.log('null');
        return;
      }
      const raw = JSON.parse(readFileSync(policyFile, 'utf8')) as unknown;
      parseBankPolicy(raw);
      console.log(JSON.stringify(raw));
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
      console.error('usage: bankctl set-policy < policy.json | bankctl show-policy | bankctl create-order < invoice.json');
      process.exit(2);
  }
}

try {
  main(process.argv[2]);
} catch (err) {
  console.error(`bankctl: ${(err as Error).message}`);
  process.exit(1);
}
