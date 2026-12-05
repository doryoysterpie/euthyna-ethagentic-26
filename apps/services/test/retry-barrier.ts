import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export async function overlappingPosts(target: string, body: unknown, count: number, timeout = 15_000, onForward?: (arrivals: number) => void) {
  const arrived = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  let total = 0;
  const proxy = createServer(async (req, res) => {
    active++;
    peak = Math.max(peak, active);
    res.once('close', () => active--);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (++total === count) arrived.resolve();
      await arrived.promise;
      onForward?.(total);
      const upstream = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) });
      res.writeHead(upstream.status).end(await upstream.text());
    } catch {
      res.writeHead(503).end();
    }
  });
  await new Promise<void>((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve));
  const timer = setTimeout(() => arrived.reject(new Error('request barrier expired')), timeout);
  void arrived.promise.catch(() => {});
  try {
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const send = async () => {
      const r = await fetch(url, { method: 'POST', body: JSON.stringify(body) });
      return { status: r.status, text: await r.text() };
    };
    const replies = await Promise.all(Array.from({ length: count }, send));
    assert.equal(peak, count, 'requests in flight together');
    return replies;
  } finally {
    clearTimeout(timer);
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
}
