// The relayer's chain-time wait and its read-back checks, without a chain: a block answer that
// arrives after the deadline authorises nothing, and a settlement whose event names another order,
// or whose event or transfer pays another address or another amount, fails its check.

import assert, { AssertionError } from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Hex } from 'viem';
import type { Manifest } from '../src/chain/manifest.ts';
import { ChainBehindResult, monotonicMs, settlementChecks, waitForChainTime, type ReadBack, type SettlementExpectation } from '../src/chain/settle.ts';

test('a block answer that reaches completedAt but arrives after the deadline throws ChainBehindResult at the deadline, without waiting for the answer', { timeout: 10_000 }, async () => {
  // The answer is held until the wait has given up, so a wait that waited for it would never end.
  let answer = (): void => {};
  let entered = 0;
  const pub = { getBlock: () => new Promise<{ timestamp: bigint }>((r) => { entered += 1; answer = () => r({ timestamp: 100n }); }) };
  const started = monotonicMs();
  let timer!: NodeJS.Timeout;
  const stuck = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AssertionError({ message: 'the wait was still waiting for the held block answer 2,000 ms after a 15 ms deadline' })), 2_000);
  });
  try {
    await assert.rejects(Promise.race([waitForChainTime(pub, 50n, { timeoutMs: 15, pollMs: 5 }), stuck]), (err: unknown) => err instanceof ChainBehindResult);
  } finally {
    clearTimeout(timer);
  }
  const elapsed = monotonicMs() - started;
  assert.equal(entered, 1, 'the wait did not enter the held block read, or entered a second one while it was held');
  assert.ok(elapsed >= 15, `the wait gave up ${elapsed} ms after it started, before the 15 ms deadline`);
  answer();
});

test('a deadline timer that wakes while the monotonic clock still reads 50 ms before the deadline is set again: the held read is refused only once the clock reaches the deadline', { timeout: 10_000 }, async (t) => {
  const real = performance.now.bind(performance);
  t.after(() => { performance.now = real; });
  const deadline = real() + 100;
  // Once the timer is set, the clock reads 50 ms behind the time the timer runs on.
  const pub = { getBlock: () => { setImmediate(() => { performance.now = () => real() - 50; }); return new Promise<{ timestamp: bigint }>(() => undefined); } };
  await assert.rejects(waitForChainTime(pub, 50n, { timeoutMs: 100, pollMs: 5, deadline }), (err: unknown) => err instanceof ChainBehindResult);
  const at = monotonicMs();
  performance.now = real;
  assert.ok(at >= deadline, `the held read was refused ${(deadline - at).toFixed(1)} ms before the deadline`);
});

test('a block answer that reaches completedAt within the deadline returns its timestamp', async () => {
  const pub = { getBlock: async () => ({ timestamp: 100n }) };
  assert.equal(await waitForChainTime(pub, 50n, { timeoutMs: 1_000, pollMs: 5 }), 100n);
});

test('a chain that stays behind with a poll interval longer than the deadline: the wait lasts until the deadline itself, starts no block read at or after it, then throws ChainBehindResult', { timeout: 10_000 }, async () => {
  // The test sets the deadline itself, so each read is compared with the instant the wait uses.
  const reads: number[] = [];
  const deadline = monotonicMs() + 100;
  const pub = { getBlock: async () => { reads.push(monotonicMs()); return { timestamp: 10n }; } };
  await assert.rejects(waitForChainTime(pub, 50n, { timeoutMs: 100, pollMs: 1_000, deadline }), (err: unknown) => err instanceof ChainBehindResult);
  const ended = monotonicMs();
  assert.ok(ended >= deadline, `the wait gave up ${deadline - ended} ms before its deadline`);
  // A wait that slept a whole poll interval would end at least 1,000 ms after its first read.
  assert.ok(ended - reads[0]! < 1_000, `the wait slept a whole 1,000 ms poll interval past a 100 ms deadline`);
  assert.ok(reads.length >= 1 && reads.every((at) => at < deadline), `a block read started ${reads.map((at) => at - deadline).join(', ')} ms from the deadline`);
});

const addr = () => privateKeyToAddress(generatePrivateKey());
const hash = (c: string): Hex => `0x${c.repeat(64)}`;
const vault = addr();
// A full manifest: settlementChecks parses the manifest it is given, as every exported function that takes one does.
const manifest: Manifest = {
  chainId: 31337,
  settlementVault: vault,
  mockUSDC: addr(),
  paymentTokenDecimals: 6,
  bankAuthority: addr(),
  releaseAuthority: addr(),
  buyerAgent: addr(),
  providers: { alpha: { signer: addr(), payoutRecipient: addr() }, beta: { signer: addr(), payoutRecipient: addr() } },
};
const e: SettlementExpectation = { orderId: hash('1'), payout: addr(), fee: 4_000_000n };
const facts = (over: { event?: Partial<ReadBack['event']>; transfer?: Partial<ReadBack['transfer']> } = {}): ReadBack => ({
  settled: true,
  anchoredEvidence: hash('e'),
  recomputedEvidence: hash('e'),
  event: { orderId: e.orderId, evidenceBundleHash: hash('e'), payoutRecipient: e.payout, agreedFee: e.fee, ...over.event },
  transfer: { token: manifest.mockUSDC, from: vault, to: e.payout, value: e.fee, ...over.transfer },
});
const failing = (f: ReadBack) => Object.entries(settlementChecks(manifest, f, e)).filter(([, ok]) => !ok).map(([k]) => k).sort();

test('a settlement that matches the signed records passes every read-back check', () => {
  assert.deepEqual(failing(facts()), []);
});

test('an event for another order fails eventOrder', () => {
  assert.deepEqual(failing(facts({ event: { orderId: hash('2') } })), ['eventOrder']);
});

test('an event and a transfer that both pay another address fail eventPayout and transferToPayout', () => {
  const other = addr();
  assert.deepEqual(failing(facts({ event: { payoutRecipient: other }, transfer: { to: other } })), ['eventPayout', 'transferToPayout']);
});

test('an event and a transfer for another amount fail eventFee and transferFee', () => {
  assert.deepEqual(failing(facts({ event: { agreedFee: 1n }, transfer: { value: 1n } })), ['eventFee', 'transferFee']);
});

// Each address fact and the expected payout are read by the one strict reader before they are
// compared: a bad mixed-case checksum, zero or a value that is not an address fails its check, and the
// error never quotes it; any single case of the right address passes.
test('a read-back address in a malformed form fails its check, and in any single case passes', () => {
  const flip = (a: string) => { const i = [...a].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch)); return (a.slice(0, i) + (a[i] === a[i]!.toLowerCase() ? a[i]!.toUpperCase() : a[i]!.toLowerCase()) + a.slice(i + 1)) as Hex; };
  const upper = (a: string) => `0x${a.slice(2).toUpperCase()}` as Hex;
  for (const [form, make] of [['bad checksum', flip], ['zero', () => `0x${'0'.repeat(40)}` as Hex], ['marker', () => 'READBACK-MARKER' as Hex]] as const) {
    assert.deepEqual(failing(facts({ event: { payoutRecipient: make(e.payout) } })), ['eventPayout'], `event payout as ${form}`);
    assert.deepEqual(failing(facts({ transfer: { to: make(e.payout) } })), ['transferToPayout'], `transfer to as ${form}`);
    assert.deepEqual(failing(facts({ transfer: { from: make(vault) } })), ['transferFromVault'], `transfer from as ${form}`);
  }
  assert.deepEqual(failing(facts({ event: { payoutRecipient: upper(e.payout) }, transfer: { to: upper(e.payout), from: upper(vault) } })), []);
});

// The token the read-back names is checked on its own against the manifest's mockUSDC.
test('a transfer of a zero, malformed or other token fails transferToken alone, and the token in any single case passes', () => {
  for (const [form, token] of [['zero', `0x${'0'.repeat(40)}`], ['marker', 'READBACK-MARKER'], ['another address', addr()]] as const) {
    assert.deepEqual(failing(facts({ transfer: { token: token as Hex } })), ['transferToken'], `token as ${form}`);
  }
  for (const token of [manifest.mockUSDC.toLowerCase(), `0x${manifest.mockUSDC.slice(2).toUpperCase()}`]) {
    assert.deepEqual(failing(facts({ transfer: { token: token as Hex } })), []);
  }
});

test('a transfer from another address fails transferFromVault', () => {
  assert.deepEqual(failing(facts({ transfer: { from: addr() } })), ['transferFromVault']);
});

test('a wall clock that steps 800 ms backward at the first block read: the wait still ends at its 100 ms deadline on the monotonic clock, and no block read starts after it, so the block that reaches completedAt later is never accepted', { timeout: 10_000 }, async (t) => {
  // Every read before the 100 ms deadline finds the chain behind; a read after it would find it caught up.
  const wall = Date.now;
  t.after(() => { Date.now = wall; });
  // The test sets the deadline itself, so each read is compared with the instant the wait uses.
  // The test's own elapsed time, and the stepped wall clock, come from performance.now saved here and
  // never from monotonicMs, so a monotonicMs that reads Date.now meets the step and fails an assertion.
  const steady = performance.now.bind(performance);
  const deadline = monotonicMs() + 100;
  const started = steady();
  const reads: number[] = [];
  const pub = {
    getBlock: async () => {
      const at = steady() - started;
      if (reads.length === 0) {
        const stepped = wall() - 800;
        Date.now = () => stepped + (steady() - started);
      }
      reads.push(at);
      return { timestamp: at >= 100 ? 100n : 10n };
    },
  };
  await assert.rejects(waitForChainTime(pub, 50n, { timeoutMs: 100, pollMs: 20, deadline }), (err: unknown) => err instanceof ChainBehindResult);
  assert.ok(monotonicMs() >= deadline, 'the wait gave up before its deadline');
  assert.ok(reads.length >= 1 && reads.every((at) => at < 100), `a block read started ${reads.map((at) => Math.round(at)).join(', ')} ms after the wait began`);
});
