import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { Clock } from '../clock.ts';
import { readDelivery } from './store.ts';

// HTTP surface of ProviderService, run as alpha and as beta with the same code.
// /quote, /deliver and /verify are added once the shared record types land (E-02).

export interface ProviderDeps {
  readonly name: 'alpha' | 'beta';
  readonly db: DatabaseSync;
  readonly clock: Clock;
}

export function providerApp({ name, db }: ProviderDeps): Hono {
  const app = new Hono();

  app.get('/health', (c) => c.json({ service: `provider-${name}`, ok: true }));

  // The stored acknowledgement for a delivery, byte for byte. It carries no field value or salt.
  app.get('/deliveries/:deliveryId/ack', (c) => {
    const stored = readDelivery(db, c.req.param('deliveryId').toLowerCase());
    if (stored === undefined) return c.json({ code: 'NO_DELIVERY' }, 404);
    return c.body(stored.ackJson, 200, { 'content-type': 'application/json' });
  });

  return app;
}
