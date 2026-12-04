import type { DatabaseSync } from 'node:sqlite';
import { readClock, type Clock } from '../clock.ts';
import { writeTransaction } from '../store.ts';
import { lookupRoute } from './routes.ts';

// The release service's one outbound client. Every call to a provider goes through `send`,
// which takes a provider signer (never a URL), resolves the destination from the route table,
// and logs the request in outbound_requests before it leaves. The log is the request counter.
//
// Order of a send: the payload is serialized; inside one write transaction the log row is written,
// then the clock is read; the transaction commits and the transport is called. With `notAfter`, a
// read later than `notAfter` rolls the transaction back and throws DeadlinePassed; a read outside
// 0..2^63 - 1 rolls it back and throws ClockOutOfRange. A refused send writes nothing, is not
// counted, and nothing leaves. The row's sent_at is the time read.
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
      // The log row, then the deadline read, in one transaction; then the transport call.
      const now = writeTransaction(db, () => {
        const logged = insert.run(route.providerSigner, method, url.pathname, payload === undefined ? 0 : Buffer.byteLength(payload));
        const read = readClock(clock);
        if (options.notAfter !== undefined && read > options.notAfter) {
          throw new DeadlinePassed(`deadline ${options.notAfter} passed at ${read}`);
        }
        stamp.run(read, Number(logged.lastInsertRowid));
        return read;
      });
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
