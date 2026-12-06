import { Hono, type Context } from 'hono';
import { handleDeliver, handleQuote, handleVerify, type HttpResult, type ProviderServiceDeps } from './service.ts';
import { parseStrictJson } from '../chain/strict-json.ts';
import { signedToWire } from '../records/wire.ts';
import { StoredRecordError } from '../store.ts';
import { readDelivery } from './store.ts';

// HTTP surface of ProviderService, run as alpha and as beta with the same code.

export interface ProviderDeps extends ProviderServiceDeps {
  readonly name: 'alpha' | 'beta';
}

export function providerApp(deps: ProviderDeps): Hono {
  const { name, db } = deps;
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

  app.get('/health', (c) => c.json({ service: `provider-${name}`, ok: true }));

  app.post('/quote', async (c) => send(c, handleQuote(deps, await readJson(c))));
  app.post('/deliver', async (c) => send(c, handleDeliver(deps, await readJson(c))));
  app.post('/verify', async (c) => send(c, handleVerify(deps, await readJson(c))));

  // The stored acknowledgement for a delivery, as the record parser read it within its bounds and
  // written again from that parsed record, never the stored text. It carries no field value or salt.
  app.get('/deliveries/:deliveryId/ack', (c) => {
    const stored = readDelivery(db, c.req.param('deliveryId').toLowerCase());
    if (stored === undefined) return c.json({ code: 'NO_DELIVERY' }, 404);
    return c.body(JSON.stringify(signedToWire('DeliveryAck', stored.ack)), 200, { 'content-type': 'application/json' });
  });

  return app;
}
