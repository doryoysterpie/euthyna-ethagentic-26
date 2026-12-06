import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { DatabaseSync } from 'node:sqlite';
import { strictAddress } from '@euthyna/shared';
import type { Address } from 'viem';
import { readClock, type Clock } from '../clock.ts';
import { writeTransaction } from '../store.ts';
import { lookupRoute } from './routes.ts';

// The release service's one outbound client. Every call to a provider goes through `send`,
// which takes a provider signer (never a URL), resolves the destination from the route table,
// and logs the request in outbound_requests before it leaves.
//
// Order of a send:
//   1. the payload is serialized and the row is committed as PENDING;
//   2. the clock is read and, with `notAfter`, compared with the deadline; nothing else happens
//      between this read and the transport call. A read outside 0..2^63 - 1 marks the row REFUSED
//      and throws ClockOutOfRange; a read later than `notAfter` marks it REFUSED with that time and
//      throws DeadlinePassed. Nothing leaves.
//   3. the transport is called;
//   4. the row is marked DISPATCHED with the time read in step 2, which the response carries as
//      sentAt.
// A process stopped between steps 1 and 4 leaves the row PENDING: whether the transport was
// reached is unknown. When a client is created for the store, every PENDING row, left by a process
// that stopped, becomes INDETERMINATE. The request counter counts DISPATCHED rows: requests handed
// to the transport. It does not count what a provider received.
//
// One abort deadline, `timeoutMs` of wall time from the transport call, covers the whole exchange:
// the response and the reading of its body. When it passes the send throws ExchangeTimeout.

export interface OutboundResponse {
  readonly status: number;
  readonly body: string;
  /** The time read immediately before the transport was called. */
  readonly sentAt: bigint;
}

export class UnknownRouteError extends Error {}

/**
 * The provider signer a caller names, read by the one strict reader (a bad mixed-case checksum, zero
 * and anything that is not an address are refused). The message is fixed and never quotes the value.
 */
function readSigner(value: unknown): Address {
  try {
    return strictAddress(value, 'the provider signer is not an address');
  } catch {
    throw new UnknownRouteError('the provider signer is not an address');
  }
}

/** The send's deadline had passed when its clock was read: the row is REFUSED and nothing was sent. */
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
  /** DISPATCHED rows: requests handed to the transport. */
  count(providerSigner?: string): number;
  /** PENDING rows: logged, not yet marked as handed to the transport. */
  pending(): number;
  /** INDETERMINATE rows: logged by a process that stopped before marking them. */
  indeterminate(): number;
}

/**
 * Test hook: OUTBOUND_STOP_AT=logged stops the process with SIGKILL after the PENDING row commits;
 * OUTBOUND_STOP_AT=handed stops it after the transport call and before the row is marked.
 */
function stopAt(step: string): void {
  if (process.env.OUTBOUND_STOP_AT === step) process.kill(process.pid, 'SIGKILL');
}

/**
 * The outbound client's default transport. Each call opens its own connection, with no agent, so no
 * pooled connection that sat idle while a send was held is ever reused, and the provider closes the
 * connection after its answer (`connection: close`). A redirect is refused, as `redirect: 'error'`
 * refuses it for fetch. Only what `send` passes is read from `init`: method, headers, a string body
 * and the abort signal.
 */
export const connectionPerSend = ((input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  const open = url.protocol === 'http:' ? httpRequest : url.protocol === 'https:' ? httpsRequest : undefined;
  if (open === undefined) return Promise.reject(new TypeError(`outbound protocol not supported: ${url.protocol}`));
  return new Promise<Response>((resolve, reject) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined), connection: 'close' };
    const req = open(url, { method: init.method ?? 'GET', headers, agent: false, signal: init.signal ?? undefined }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        reject(new TypeError('outbound redirect refused'));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve(new Response(status === 204 ? null : Buffer.concat(chunks), { status }));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.end(typeof init.body === 'string' ? init.body : undefined);
  });
}) as typeof fetch;

export function createOutboundClient(
  db: DatabaseSync,
  clock: Clock,
  fetchImpl: typeof fetch = connectionPerSend,
  { timeoutMs = 10_000 }: OutboundClientOptions = {},
): OutboundClient {
  const insert = db.prepare(
    "INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at, state) VALUES (?, ?, ?, ?, -1, 'PENDING')",
  );
  const mark = db.prepare('UPDATE outbound_requests SET state = ?, sent_at = ? WHERE id = ?');
  db.exec("UPDATE outbound_requests SET state = 'INDETERMINATE' WHERE state = 'PENDING'");
  return {
    async send(providerSigner, method, path, body, options = {}) {
      const route = lookupRoute(db, readSigner(providerSigner));
      if (route === undefined) throw new UnknownRouteError('no route for the provider signer');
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
      const id = writeTransaction(db, () => insert.run(route.providerSigner, method, url.pathname, payload === undefined ? 0 : Buffer.byteLength(payload)).lastInsertRowid);
      stopAt('logged');
      let sentAt: bigint;
      try {
        sentAt = readClock(clock);
      } catch (err) {
        mark.run('REFUSED', -1n, id);
        throw err;
      }
      if (options.notAfter !== undefined && sentAt > options.notAfter) {
        mark.run('REFUSED', sentAt, id);
        throw new DeadlinePassed(`deadline ${options.notAfter} passed at ${sentAt}`);
      }
      let handed: Promise<Response>;
      try {
        handed = Promise.resolve(fetchImpl(url, init));
      } catch (err) {
        handed = Promise.reject(err);
      }
      stopAt('handed');
      mark.run('DISPATCHED', sentAt, id);
      const exchange = handed.then(async (res) => ({ status: res.status, body: await res.text(), sentAt }));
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
          ? db.prepare("SELECT COUNT(*) AS n FROM outbound_requests WHERE state = 'DISPATCHED'").get()
          : db
              .prepare("SELECT COUNT(*) AS n FROM outbound_requests WHERE state = 'DISPATCHED' AND provider_signer = ?")
              .get(readSigner(providerSigner).toLowerCase())
      ) as { n: number };
      return Number(row.n);
    },

    pending() {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM outbound_requests WHERE state = 'PENDING'").get() as { n: number }).n);
    },
    indeterminate() {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM outbound_requests WHERE state = 'INDETERMINATE'").get() as { n: number }).n);
    },
  };
}
