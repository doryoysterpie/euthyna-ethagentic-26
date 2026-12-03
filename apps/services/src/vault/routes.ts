import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { writeTransaction } from '../store.ts';

// The release service's own route table: provider signer -> fixed service address and pinned
// payout address. Destinations come only from here, never from a request or a quote.

export interface Route {
  readonly providerSigner: string;
  readonly baseUrl: string;
  readonly payoutAddress: string;
}

const norm = (address: string): string => address.toLowerCase();

/** Builds the routes from the committed public addresses file and the compose service names. */
export function routesFromAddressesFile(path: string, baseUrls: Readonly<Record<string, string>>): Route[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    providers: Record<string, { signer: string; payout: string }>;
  };
  return Object.entries(parsed.providers).map(([name, p]) => {
    const baseUrl = baseUrls[name];
    if (baseUrl === undefined) throw new Error(`no service address configured for provider ${name}`);
    return { providerSigner: p.signer, baseUrl, payoutAddress: p.payout };
  });
}

/** Replaces the whole route table. */
export function seedRoutes(db: DatabaseSync, routes: readonly Route[]): void {
  writeTransaction(db, () => {
    db.exec('DELETE FROM routes');
    const insert = db.prepare('INSERT INTO routes (provider_signer, base_url, payout_address) VALUES (?, ?, ?)');
    for (const r of routes) insert.run(norm(r.providerSigner), r.baseUrl, norm(r.payoutAddress));
  });
}

export function lookupRoute(db: DatabaseSync, providerSigner: string): Route | undefined {
  const row = db
    .prepare('SELECT provider_signer, base_url, payout_address FROM routes WHERE provider_signer = ?')
    .get(norm(providerSigner)) as { provider_signer: string; base_url: string; payout_address: string } | undefined;
  return row === undefined
    ? undefined
    : { providerSigner: row.provider_signer, baseUrl: row.base_url, payoutAddress: row.payout_address };
}

/**
 * The recipient rule: the signer has a route row, and every presented payout address equals
 * the pinned payout address for that signer.
 */
export function recipientMatches(db: DatabaseSync, providerSigner: string, ...payouts: readonly string[]): boolean {
  const route = lookupRoute(db, providerSigner);
  if (route === undefined || payouts.length === 0) return false;
  return payouts.every((p) => norm(p) === route.payoutAddress);
}
