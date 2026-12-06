import type { DatabaseSync } from 'node:sqlite';
import { strictAddress } from '@euthyna/shared';
import { loadPinned } from '../config.ts';
import { writeTransaction } from '../store.ts';

// The release service's own route table: provider signer -> fixed service address and pinned
// payout address. Destinations come only from here, never from a request or a quote.

export interface Route {
  readonly providerSigner: string;
  readonly baseUrl: string;
  readonly payoutAddress: string;
}

/**
 * The table's key for an address: the address read by the one strict reader (a bad mixed-case checksum,
 * zero and anything that is not an address are refused), written in lower case as the table holds it.
 */
const key = (address: unknown, where: string): string => strictAddress(address, `${where}: not an address`).toLowerCase();
/** The key, or undefined when the strict reader refuses the value. */
function keyOrNone(address: unknown, where: string): string | undefined {
  try {
    return key(address, where);
  } catch {
    return undefined;
  }
}

/**
 * Builds the routes from the committed public addresses file, read and checked by loadPinned, and the
 * compose service names.
 */
export function routesFromAddressesFile(path: string, baseUrls: Readonly<Record<string, string>>): Route[] {
  const { providers } = loadPinned(path);
  return Object.entries(providers).map(([name, p]) => {
    const baseUrl = baseUrls[name];
    if (baseUrl === undefined) throw new Error('no service address configured for provider');
    return { providerSigner: p.signer, baseUrl, payoutAddress: p.payout };
  });
}

/** Replaces the whole route table. Every address is read before anything is written; a refusal writes nothing. */
export function seedRoutes(db: DatabaseSync, routes: readonly Route[]): void {
  const rows = routes.map((r) => [key(r.providerSigner, 'route signer'), r.baseUrl, key(r.payoutAddress, 'route payout address')] as const);
  writeTransaction(db, () => {
    db.exec('DELETE FROM routes');
    const insert = db.prepare('INSERT INTO routes (provider_signer, base_url, payout_address) VALUES (?, ?, ?)');
    for (const row of rows) insert.run(...row);
  });
}

/**
 * The route for `providerSigner`, or undefined when it has none, or when the strict reader refuses
 * `providerSigner` or either address in the stored row. Both addresses are returned in lower case.
 */
export function lookupRoute(db: DatabaseSync, providerSigner: string): Route | undefined {
  const signer = keyOrNone(providerSigner, 'provider signer');
  if (signer === undefined) return undefined;
  const row = db
    .prepare('SELECT provider_signer, base_url, payout_address FROM routes WHERE provider_signer = ?')
    .get(signer) as { provider_signer: string; base_url: string; payout_address: string } | undefined;
  if (row === undefined) return undefined;
  const storedSigner = keyOrNone(row.provider_signer, 'stored route signer');
  const payoutAddress = keyOrNone(row.payout_address, 'stored route payout address');
  if (storedSigner === undefined || payoutAddress === undefined) return undefined;
  return { providerSigner: storedSigner, baseUrl: row.base_url, payoutAddress };
}

/**
 * The recipient rule: the signer has a route row, and every presented payout address equals
 * the pinned payout address for that signer.
 */
export function recipientMatches(db: DatabaseSync, providerSigner: string, ...payouts: readonly string[]): boolean {
  const route = lookupRoute(db, providerSigner);
  if (route === undefined || payouts.length === 0) return false;
  return payouts.every((p) => keyOrNone(p, 'payout address') === route.payoutAddress);
}
