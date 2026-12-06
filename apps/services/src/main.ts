import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { clockFromEnv } from './clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from './config.ts';
import { providerApp } from './provider/app.ts';
import { migrateProviderStore } from './provider/store.ts';
import { LAYOUT, parseRole, storePath } from './roles.ts';
import { openStore } from './store.ts';
import { vaultApp } from './vault/app.ts';
import { createOutboundClient } from './vault/outbound.ts';
import { routesFromAddressesFile, seedRoutes } from './vault/routes.ts';
import { migrateVaultStore } from './vault/schema.ts';

const role = parseRole(process.env.SERVICE_ROLE);
const dataRoot = process.env.DATA_DIR ?? '/data';
const port = Number(process.env.PORT ?? '8080');
const clock = clockFromEnv();

const addressesFile = process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json';
const pinned = loadPinned(addressesFile);
const domain = domainFromEnv();

// Every key this role holds is checked against its pinned address before the store is opened, so
// a wrong key stops startup with no store created.
const keys = {
  bank: role === 'vault-release' ? keyFromEnv('BANK_AUTHORITY_PRIVATE_KEY', pinned.bankAuthority) : undefined,
  release: role === 'vault-release' ? keyFromEnv('RELEASE_AUTHORITY_PRIVATE_KEY', pinned.releaseAuthority) : undefined,
  provider:
    role === 'provider-alpha' || role === 'provider-beta'
      ? keyFromEnv('PROVIDER_SIGNER_PRIVATE_KEY', pinned.providers[role === 'provider-alpha' ? 'alpha' : 'beta'].signer)
      : undefined,
  buyer: role === 'buyer-agent' ? keyFromEnv('BUYER_AGENT_PRIVATE_KEY', pinned.buyerAgent) : undefined,
};

const path = storePath(dataRoot, role);
const db = openStore(path);

let app: Hono;
switch (role) {
  case 'vault-release': {
    // bankctl signs with the bank key; the service checks it above so a wrong key stops startup.
    migrateVaultStore(db);
    const routes = routesFromAddressesFile(addressesFile, {
      alpha: process.env.PROVIDER_ALPHA_URL ?? 'http://provider-alpha:8080',
      beta: process.env.PROVIDER_BETA_URL ?? 'http://provider-beta:8080',
    });
    seedRoutes(db, routes);
    app = vaultApp({
      db,
      clock,
      domain,
      pinned,
      outbound: createOutboundClient(db, clock),
      releaseKey: keys.release!,
    });
    break;
  }
  case 'provider-alpha':
  case 'provider-beta':
  {
    migrateProviderStore(db);
    const name = role === 'provider-alpha' ? 'alpha' : 'beta';
    const identity = pinned.providers[name];
    app = providerApp({
      name,
      db,
      clock,
      domain,
      pinned,
      identity,
      signerKey: keys.provider!,
    });
    break;
  }
  case 'buyer-agent': {
    // The buyer signs from its scripts; the service checks the key above so a wrong key stops startup.
    // Creates the buyer's release store; serves the health check.
    const { migrateBuyerStore } = await import('./buyer/release-store.ts');
    migrateBuyerStore(db);
    const { Hono } = await import('hono');
    app = new Hono();
    app.get('/health', (c) => c.json({ service: role, ok: true }));
    break;
  }
}

serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
  console.log(`${role} (${LAYOUT[role].user}) listening on ${info.port}, store ${path}`);
});

const shutdown = () => {
  db.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
