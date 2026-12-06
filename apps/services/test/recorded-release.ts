import { readFileSync } from 'node:fs';
import type { RecordDomain } from '@euthyna/shared';
import type { Pinned } from '../src/config.ts';
import { openStore } from '../src/store.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';
import { fixture } from './order-fixture.ts';

const evidence = new URL('../../../packages/verifier/test/fixtures/sepolia/', import.meta.url);
export function readPublicEvidence(name: string) {
  return JSON.parse(readFileSync(new URL(name, evidence), 'utf8'));
}

export function recordedRelease(name: string) {
  const { domain, openings, records } = readPublicEvidence(name);
  const manifest = readPublicEvidence('manifest.json');
  const provider = (key: 'alpha' | 'beta') => ({
    signer: manifest.providers[key].signer, payout: manifest.providers[key].payoutRecipient,
  });
  const pinned: Pinned = {
    bankAuthority: manifest.bankAuthority, releaseAuthority: manifest.releaseAuthority, buyerAgent: manifest.buyerAgent,
    providers: { alpha: provider('alpha'), beta: provider('beta') },
  };
  const db = openStore(':memory:');
  migrateVaultStore(db);
  seedRoutes(db, Object.entries(pinned.providers).map(([key, p]) => ({
    providerSigner: p.signer, payoutAddress: p.payout, baseUrl: 'http://' + key,
  })));
  const orderId: string = records.mandate.message.orderId;
  const allowed = { names: openings.mandate.allowedNames, mandatePolicySalt: openings.mandate.mandatePolicySalt };
  db.prepare(
    'INSERT INTO mandates (order_id, mandate_hash, mandate_json, allowed_fields, invoice_json, salts_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    orderId.toLowerCase(), records.acceptance.message.mandateHash, JSON.stringify(records.mandate),
    JSON.stringify(allowed), JSON.stringify(fixture.invoice), JSON.stringify(fixture.fieldValueSalts), 0,
  );
  const selected = records.acceptance.message.payoutRecipient.toLowerCase() === pinned.providers.alpha.payout.toLowerCase()
    ? openings.alpha : openings.beta;
  const body = { mandate: records.mandate, quotes: [records.alpha, records.beta], acceptance: records.acceptance,
    releaseRequest: records.releaseRequest, requestedFields: selected.requiredNames, quoteFieldsSalt: selected.quoteFieldsSalt };
  return { ctx: { db, domain: domain as RecordDomain, pinned }, body, orderId, ack: records.deliveryAck.message, records, openings };
}
