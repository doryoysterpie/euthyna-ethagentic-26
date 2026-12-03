import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { Clock } from '../clock.ts';
import type { OutboundClient } from './outbound.ts';

// HTTP surface of vault-release. Orders are never created over HTTP: bankctl runs inside the
// container. The release and mandate routes are added once the shared record types land (E-02).

export interface VaultDeps {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly outbound: OutboundClient;
}

export function vaultApp({ db, outbound }: VaultDeps): Hono {
  const app = new Hono();

  app.get('/health', (c) => c.json({ service: 'vault-release', ok: true }));

  // Bank-side payables status for one order.
  app.get('/orders/:orderId/status', (c) => {
    const row = db
      .prepare('SELECT status, updated_at FROM payables_status WHERE order_id = ?')
      .get(c.req.param('orderId').toLowerCase()) as { status: string; updated_at: number } | undefined;
    if (row === undefined) return c.json({ code: 'UNKNOWN_ORDER' }, 404);
    return c.json({ orderId: c.req.param('orderId').toLowerCase(), status: row.status, updatedAt: Number(row.updated_at) });
  });

  // The outbound request counter, read by the acceptance tests.
  app.get('/ops/outbound-count', (c) => c.json({ count: outbound.count() }));

  return app;
}
