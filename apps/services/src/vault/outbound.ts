import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../clock.ts';
import { lookupRoute } from './routes.ts';

// The release service's one outbound client. Every call to a provider goes through `send`,
// which takes a provider signer (never a URL), resolves the destination from the route table,
// and logs the request in outbound_requests before it leaves. The log is the request counter.
//
// Order of a send: the payload is serialized, the log row is written, then the clock is read, and
// the transport is called straight after that read with nothing that can block in between. With
// `notAfter`, a read later than `notAfter` deletes the log row and throws DeadlinePassed, so a
// refused send is not counted and nothing leaves. The row's sent_at is the time read.
//
// One abort deadline, `timeoutMs` of wall time from the transport call, covers the whole exchange:
// the response and the reading of its body. When it passes the send throws ExchangeTimeout.

export interface OutboundResponse {
  readonly status: number;
  readonly body: string;
}

export class UnknownRouteError extends Error {}

/** The send's deadline had passed when its payload was ready: nothing was logged or sent. */
export class DeadlinePassed extends Error {}

/** The exchange, response and body, did not finish within the client's timeout. */
export class ExchangeTimeout extends Error {}

export interface OutboundClientOptions {
  /** Wall-clock limit on one whole exchange, response and body, in milliseconds. Default 10 000. */
  readonly timeoutMs?: number;
}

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
  { timeoutMs = 10_000 }: OutboundClientOptions = {},
): OutboundClient {
  const insert = db.prepare(
    'INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at) VALUES (?, ?, ?, ?, -1)',
  );
  const remove = db.prepare('DELETE FROM outbound_requests WHERE id = ?');
  const stamp = db.prepare('UPDATE outbound_requests SET sent_at = ? WHERE id = ?');
  return {
    async send(providerSigner, method, path, body, options = {}) {
      const route = lookupRoute(db, providerSigner);
      if (route === undefined) throw new UnknownRouteError(`no route for provider signer ${providerSigner}`);
      if (!path.startsWith('/') || path.startsWith('//')) throw new Error(`outbound path must be absolute: ${path}`);
      const base = new URL(route.baseUrl);
      const url = new URL(path, base);
      if (url.origin !== base.origin) throw new Error(`outbound path left the routed origin: ${path}`);

      const payload = body === undefined ? undefined : JSON.stringify(body);
      const abort = new AbortController();
      const init: RequestInit = { method, redirect: 'error', signal: abort.signal };
      if (payload !== undefined) {
        init.body = payload;
        init.headers = { 'content-type': 'application/json' };
      }
      const logged = insert.run(route.providerSigner, method, url.pathname, payload === undefined ? 0 : Buffer.byteLength(payload));
      const id = Number(logged.lastInsertRowid);

      // The deadline read, then the transport call: nothing between them can block.
      const now = clock.nowSeconds();
      if (options.notAfter !== undefined && now > options.notAfter) {
        remove.run(id);
        throw new DeadlinePassed(`deadline ${options.notAfter} passed at ${now}`);
      }
      const exchange = Promise.resolve(fetchImpl(url, init)).then(async (res) => ({ status: res.status, body: await res.text() }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new ExchangeTimeout(`no complete answer within ${timeoutMs} ms`);
          abort.abort(err);
          reject(err);
        }, timeoutMs);
      });

      try {
        stamp.run(now, id);
        return await Promise.race([exchange, expired]);
      } finally {
        clearTimeout(timer);
        exchange.catch(() => undefined);
      }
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
