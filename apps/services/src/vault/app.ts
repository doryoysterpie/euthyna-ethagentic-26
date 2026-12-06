import { Hono, type Context } from 'hono';
import { mandateView, readOrder } from './orders.ts';
import { handleRelease, type HttpResult, type ReleaseDeps } from './release.ts';
import { handleResult } from './status.ts';
import { parseStrictJson } from '../chain/strict-json.ts';
import { readStatement, StoredRecordError } from '../store.ts';

// HTTP surface of vault-release. Orders are never created over HTTP: bankctl runs inside the container.

export function vaultApp(deps: ReleaseDeps): Hono {
  const { db, outbound } = deps;
  const app = new Hono();

  const send = (c: Context, r: HttpResult) => c.body(r.body, r.status as 200, { 'content-type': 'application/json' });
  const readJson = async (c: Context): Promise<unknown> => {
    try {
      return parseStrictJson(await c.req.text());
    } catch {
      return undefined;
    }
  };

  // A stored row outside the record parser's bounds is never served: every route answers it with
  // this fixed code, and the row is not quoted.
  app.onError((err, c) => {
    if (err instanceof StoredRecordError) return c.json({ code: 'STORE_RECORD_INVALID' }, 500);
    throw err;
  });

  app.get('/health', (c) => c.json({ service: 'vault-release', ok: true }));

  // The signed Mandate and the allowed-field opening. No field value and no value salt.
  app.get('/orders/:orderId/mandate', (c) => {
    const order = readOrder(db, c.req.param('orderId'));
    if (order === undefined) return c.json({ code: 'UNKNOWN_ORDER' }, 404);
    return c.json(mandateView(order));
  });

  app.post('/release', async (c) => send(c, await handleRelease(deps, await readJson(c))));

  // The buyer forwards the provider's result; the bank-side status is recorded once.
  app.post('/orders/:orderId/result', async (c) => send(c, handleResult(deps, c.req.param('orderId'), await readJson(c))));

  // Bank-side payables status for one order.
  app.get('/orders/:orderId/status', (c) => {
    const row = readStatement(db, 'SELECT status, updated_at FROM payables_status WHERE order_id = ?').get(c.req.param('orderId').toLowerCase()) as
      | { status: string; updated_at: bigint }
      | undefined;
    if (row === undefined) return c.json({ code: 'UNKNOWN_ORDER' }, 404);
    // Integers leave as decimal strings, as every signed record's integers do.
    return c.json({ orderId: c.req.param('orderId').toLowerCase(), status: row.status, updatedAt: row.updated_at.toString() });
  });

  // The outbound request counter, read by the acceptance tests: requests handed to the transport,
  // and logged attempts whose process stopped before the transport was called.
  app.get('/ops/outbound-count', (c) => c.json({ count: outbound.count(), pending: outbound.pending(), indeterminate: outbound.indeterminate() }));

  return app;
}
