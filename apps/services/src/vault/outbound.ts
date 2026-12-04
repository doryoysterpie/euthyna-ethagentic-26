import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../clock.ts';
import { lookupRoute } from './routes.ts';

// The release service's one outbound client. Every call to a provider goes through `send`,
// which takes a provider signer (never a URL), resolves the destination from the route table,
// and logs the request in outbound_requests before it leaves. The log is the request counter.
// A send with `notAfter` reads the clock once, after its payload is serialized, and goes out only
// if that time is at or before `notAfter`; otherwise it throws DeadlinePassed and logs nothing.

export interface OutboundResponse {
  readonly status: number;
  readonly body: string;
}

export class UnknownRouteError extends Error {}

/** The send's deadline had passed when its payload was ready: nothing was logged or sent. */
export class DeadlinePassed extends Error {}

export interface SendOptions {
  /** The latest time, in Unix seconds, at which this request may leave. */
  readonly notAfter?: bigint;
}

export interface OutboundClient {
  send(providerSigner: string, method: 'GET' | 'POST', path: string, body?: unknown, options?: SendOptions): Promise<OutboundResponse>;
  count(providerSigner?: string): number;
}

export function createOutboundClient(
  db: DatabaseSync,
  clock: Clock,
  fetchImpl: typeof fetch = fetch,
): OutboundClient {
  return {
    async send(providerSigner, method, path, body, options = {}) {
      const route = lookupRoute(db, providerSigner);
      if (route === undefined) throw new UnknownRouteError(`no route for provider signer ${providerSigner}`);
      if (!path.startsWith('/') || path.startsWith('//')) throw new Error(`outbound path must be absolute: ${path}`);
      const base = new URL(route.baseUrl);
      const url = new URL(path, base);
      if (url.origin !== base.origin) throw new Error(`outbound path left the routed origin: ${path}`);

      const payload = body === undefined ? undefined : JSON.stringify(body);
      const now = clock.nowSeconds();
      if (options.notAfter !== undefined && now > options.notAfter) throw new DeadlinePassed(`deadline ${options.notAfter} passed at ${now}`);
      db.prepare(
        'INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at) VALUES (?, ?, ?, ?, ?)',
      ).run(route.providerSigner, method, url.pathname, payload === undefined ? 0 : Buffer.byteLength(payload), now);

      const init: RequestInit = { method, redirect: 'error' };
      if (payload !== undefined) {
        init.body = payload;
        init.headers = { 'content-type': 'application/json' };
      }
      const res = await fetchImpl(url, init);
      return { status: res.status, body: await res.text() };
    },

    count(providerSigner) {
      const row = (
        providerSigner === undefined
          ? db.prepare('SELECT COUNT(*) AS n FROM outbound_requests').get()
          : db
              .prepare('SELECT COUNT(*) AS n FROM outbound_requests WHERE provider_signer = ?')
              .get(providerSigner.toLowerCase())
      ) as { n: number };
      return Number(row.n);
    },
  };
}
