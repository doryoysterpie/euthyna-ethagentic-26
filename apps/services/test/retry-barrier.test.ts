import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { overlappingPosts } from './retry-barrier.ts';

test('the first HTTP request stays in flight until the other requests arrive', async () => {
  let served = 0;
  const arrivals: number[] = [];
  const service = createServer((_req, res) => { served++; res.writeHead(200).end('stored'); });
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve));
  try {
    const replies = await overlappingPosts(`http://127.0.0.1:${(service.address() as AddressInfo).port}`, {}, 4, 2000, count => arrivals.push(count));
    assert.deepEqual(arrivals, [4, 4, 4, 4], 'request forwarded before every arrival');
    assert.equal(served, 4);
    assert.ok(replies.every(r => r.status === 200 && r.text === 'stored'));
  } finally {
    service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve()));
  }
});
