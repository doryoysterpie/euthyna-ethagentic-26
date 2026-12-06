// Three local JSON-RPC endpoints in front of one upstream chain, each switchable on demand, so
// RPC failover, receipt-cache playback and the unconfirmed chain stage can be shown on local Anvil.
//
//   node scripts/rpc-switch.ts serve --upstream URL [--control PORT] [--ports P1,P2,P3]
//   node scripts/rpc-switch.ts set   [--control PORT] <1|2|3|all> <up|down|stall>
//   node scripts/rpc-switch.ts show  [--control PORT]
//
// up forwards each request to the upstream; down answers HTTP 503 without forwarding; stall holds
// the request open until the client gives up. Each endpoint counts what it received and forwarded.

import { parseStrictJson } from '../src/chain/strict-json.ts';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';

export type EndpointState = 'up' | 'down' | 'stall';
const STATES: readonly EndpointState[] = ['up', 'down', 'stall'];

export interface EndpointView {
  readonly url: string;
  readonly state: EndpointState;
  readonly received: number;
  readonly forwarded: number;
}

export interface RpcSwitch {
  readonly urls: readonly string[];
  set(index: number | 'all', state: EndpointState): void;
  view(): EndpointView[];
  close(): Promise<void>;
}

interface Endpoint {
  server: Server;
  url: string;
  state: EndpointState;
  received: number;
  forwarded: number;
}

async function readBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function listen(server: Server, port: number): Promise<number> {
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok());
  });
  return (server.address() as AddressInfo).port;
}

/** Starts `ports.length` endpoints (port 0 picks a free port) forwarding to `upstream`. */
export async function startRpcSwitch(upstream: string, ports: readonly number[] = [0, 0, 0]): Promise<RpcSwitch> {
  const endpoints: Endpoint[] = [];
  const held = new Set<import('node:http').ServerResponse>();
  for (const port of ports) {
    const ep = { url: '', state: 'up', received: 0, forwarded: 0 } as Endpoint;
    ep.server = createServer(async (req, res) => {
      ep.received += 1;
      const body = await readBody(req);
      if (ep.state === 'down') {
        res.writeHead(503, { 'content-type': 'text/plain' }).end('endpoint switched down\n');
        return;
      }
      if (ep.state === 'stall') {
        held.add(res);
        res.on('close', () => held.delete(res));
        return;
      }
      try {
        const r = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        ep.forwarded += 1;
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
      } catch {
        res.writeHead(502, { 'content-type': 'text/plain' }).end('upstream unreachable\n');
      }
    });
    ep.url = `http://127.0.0.1:${await listen(ep.server, port)}`;
    endpoints.push(ep);
  }
  return {
    urls: endpoints.map((e) => e.url),
    set(index, state) {
      if (!STATES.includes(state)) throw new Error(`state must be one of ${STATES.join(', ')}`);
      const targets = index === 'all' ? endpoints : [endpoints[index - 1]];
      if (targets.some((t) => t === undefined)) throw new Error(`endpoint must be 1 to ${endpoints.length} or all`);
      for (const t of targets as Endpoint[]) t.state = state;
    },
    view: () => endpoints.map(({ url, state, received, forwarded }) => ({ url, state, received, forwarded })),
    async close() {
      for (const res of held) res.destroy();
      await Promise.all(endpoints.map((e) => new Promise<void>((ok) => { e.server.closeAllConnections(); e.server.close(() => ok()); })));
    },
  };
}

/** Serves the switch's control routes: GET /state, and POST /set with {endpoint, state}. */
export async function startControl(sw: RpcSwitch, port: number): Promise<Server> {
  const server = createServer(async (req, res) => {
    const reply = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(`${JSON.stringify(value)}\n`);
    try {
      if (req.method === 'GET' && req.url === '/state') return reply(200, sw.view());
      if (req.method === 'POST' && req.url === '/set') {
        let asked: { endpoint: number | 'all'; state: EndpointState };
        try {
          asked = parseStrictJson((await readBody(req)).toString('utf8')) as typeof asked;
        } catch {
          return reply(400, { error: 'the body must be JSON: {"endpoint": 1 to 3 or "all", "state": "up", "down" or "stall"}' });
        }
        // set() names the allowed endpoints or states and never the value it was given.
        sw.set(asked?.endpoint, asked?.state);
        return reply(200, sw.view());
      }
      return reply(404, { error: 'not found' });
    } catch (err) {
      return reply(400, { error: (err as Error).message });
    }
  });
  await listen(server, port);
  return server;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      upstream: { type: 'string' },
      control: { type: 'string', default: '8600' },
      ports: { type: 'string', default: '8601,8602,8603' },
    },
  });
  const control = `http://127.0.0.1:${values.control}`;
  if (command === 'serve') {
    if (values.upstream === undefined) throw new Error('serve requires --upstream URL');
    const sw = await startRpcSwitch(values.upstream, values.ports.split(',').map(Number));
    await startControl(sw, Number(values.control));
    console.log(JSON.stringify({ control, endpoints: sw.view() }));
    return;
  }
  if (command === 'set') {
    const [which, state] = positionals;
    const endpoint = which === 'all' ? 'all' : Number(which);
    const r = await fetch(`${control}/set`, { method: 'POST', body: JSON.stringify({ endpoint, state }) });
    console.log((await r.text()).trim());
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (command === 'show') {
    const r = await fetch(`${control}/state`);
    console.log((await r.text()).trim());
    if (!r.ok) process.exitCode = 1;
    return;
  }
  throw new Error('usage: rpc-switch.ts <serve|set|show> (see the header of this file)');
}

if (import.meta.main) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exitCode = 2;
  });
}
