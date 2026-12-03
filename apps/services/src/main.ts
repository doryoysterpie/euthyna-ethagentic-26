import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { clockFromEnv } from './clock.ts';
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

const path = storePath(dataRoot, role);
const db = openStore(path);

let app: Hono;
switch (role) {
  case 'vault-release': {
    migrateVaultStore(db);
    const routes = routesFromAddressesFile(process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json', {
      alpha: process.env.PROVIDER_ALPHA_URL ?? 'http://provider-alpha:8080',
      beta: process.env.PROVIDER_BETA_URL ?? 'http://provider-beta:8080',
    });
    seedRoutes(db, routes);
    app = vaultApp({ db, clock, outbound: createOutboundClient(db, clock) });
    break;
  }
  case 'provider-alpha':
  case 'provider-beta':
    migrateProviderStore(db);
    app = providerApp({ name: role === 'provider-alpha' ? 'alpha' : 'beta', db, clock });
    break;
  case 'buyer-agent': {
    // The buyer's flow arrives with the order runner (E-05); for now it serves its health check.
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
