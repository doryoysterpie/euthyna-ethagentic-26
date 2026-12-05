// bankctl: order administration, run only inside the vault-release container as vaultsvc.
//
//   bankctl set-policy   < policy.json    replaces the bank policy file (mode 0600) atomically
//   bankctl show-policy                   prints the bank policy's three fields, or null when there is no file
//   bankctl create-order < invoice.json   signs a Mandate for the invoice and stores the order
//   bankctl show-reservation <orderId>    prints the reservation state for the order, or null
//   bankctl scan <orderId> < text         prints which of the order's nine values and nine value salts
//                                         occur in the text (as text or hex): labels only, never a value
//
// Output carries the order id and the Mandate digest only.

import { readFileSync } from 'node:fs';
import { clockFromEnv } from '../clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../config.ts';
import { writeFileAtomic } from '../files.ts';
import { storePath } from '../roles.ts';
import { openStore } from '../store.ts';
import { findLeaks, invoiceValueNeedles, saltNeedles } from '../chain/leak.ts';
import { createOrder, parseBankPolicy, parseInvoice, readOrder } from './orders.ts';
import { readReservation } from './reservations.ts';
import { migrateVaultStore } from './schema.ts';

const dataRoot = process.env.DATA_DIR ?? '/data';
const policyFile = process.env.BANK_POLICY_FILE ?? `${dataRoot}/vault/bank-policy.json`;
const addressesFile = process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json';

/** Standard input read as JSON; the parser's own message, which quotes the input, is never printed. */
function stdinJson(): unknown {
  const text = readFileSync(0, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('the input is not JSON');
  }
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
      let text: string;
      try {
        text = readFileSync(policyFile, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          console.log('null');
          return;
        }
        console.error('bankctl: show-policy: the bank policy file cannot be read');
        process.exit(1);
      }
      let policy: { allowedFields: unknown; maxFee: unknown; mandateTtlSeconds: unknown };
      try {
        const raw = JSON.parse(text) as { allowedFields: unknown; maxFee: unknown; mandateTtlSeconds: unknown };
        parseBankPolicy(raw);
        policy = raw;
      } catch {
        console.error('bankctl: show-policy: the bank policy file does not hold a valid policy');
        process.exit(1);
      }
      console.log(JSON.stringify({ allowedFields: policy.allowedFields, maxFee: policy.maxFee, mandateTtlSeconds: policy.mandateTtlSeconds }));
      return;
    }
    case 'create-order': {
      let policy;
      try {
        policy = parseBankPolicy(JSON.parse(readFileSync(policyFile, 'utf8')));
      } catch {
        throw new Error('create-order: the bank policy file does not hold a valid policy');
      }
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
    case 'show-reservation':
    case 'scan': {
      const orderId = process.argv[3];
      if (orderId === undefined || !/^0x[0-9a-fA-F]{64}$/.test(orderId)) throw new Error(`${command} needs an order id`);
      const db = openStore(storePath(dataRoot, 'vault-release'));
      migrateVaultStore(db);
      try {
        if (command === 'show-reservation') {
          const row = readReservation(db, orderId.toLowerCase() as `0x${string}`);
          console.log(JSON.stringify(row === undefined ? null : { state: row.state, names: row.names, hasReceipt: row.receiptJson !== null }));
          return;
        }
        const order = readOrder(db, orderId);
        if (order === undefined) throw new Error('unknown order');
        const hits = findLeaks(readFileSync(0, 'utf8'), [...invoiceValueNeedles(order.invoice), ...saltNeedles(order.salts)]);
        console.log(JSON.stringify({ hits: hits.map((h) => h.label).sort() }));
      } finally {
        db.close();
      }
      return;
    }
    default:
      console.error('usage: bankctl set-policy < policy.json | show-policy | create-order < invoice.json | show-reservation <orderId> | scan <orderId> < text');
      process.exit(2);
  }
}

try {
  main(process.argv[2]);
} catch (err) {
  console.error(`bankctl: ${(err as Error).message}`);
  process.exit(1);
}
