// scripts/run-order.ts against a stub docker on PATH, which keeps each service's policy, answers
// show-policy from it, and answers the buyer with a real audit bundle signed in a test world. Every
// container command's answer is checked: each policy is read back and compared field by field, so a
// lost or unusable set-policy answer is decided by the read-back and an acknowledgement or a stored
// policy other than the one set stops the run; a buyer answer of the wrong shape stops the run; the
// winner comes from the signed acceptance, never the buyer's label. A stop exits nonzero at its step,
// prints no result, writes no run file, runs no later command, and lets nothing a container printed,
// on stdout or stderr, reach the host's output. An invoice that is malformed, holds an unpaired
// surrogate, or holds a value too short to scan for is refused before any command runs, without
// quoting it. An audit bundle holding an invoice value stops at the pre-settle checks.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { invoiceFields } from '@euthyna/shared';
import { keccak256, toEventSignature, toFunctionSignature, type Hex } from 'viem';
import { runOrder } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { pinsOf } from '../src/chain/manifest.ts';
import { PINNED } from '../src/chain/pinned-abi.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { parseSigned } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { ADDRESS_FORMS, ADDRESS_MARKER, MANIFEST_SLOTS } from './address-forms.ts';
import { ALLOWED, scenarioInvoice, startWorld } from './world.ts';

const script = resolve(import.meta.dirname, '..', 'scripts', 'run-order.ts');
const USAGE = 'usage: run-order.ts <order1|order2|order3|order4|order5|all> --deployment DIR [--rpc http(s)://...]... [--contracts-out DIR] [--invoice PATH] [--out DIR]';
const contractsOut = resolve(import.meta.dirname, '../../../contracts/out');
const MARKER = 'stub-answer-marker';
const VALUE = 'Northgate Freight Services';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
/** Alpha wins at 3000000, labelled alpha: every pre-settle check passes for scenario order4. */
let alphaWins: { orderId: string; answer: Record<string, any> };
/** Beta wins at 3000000 (alpha asks for fields the mandate does not allow), labelled alpha. */
let betaLabelledAlpha: { orderId: string; answer: Record<string, any> };

async function buy(alpha: { fee: string; fields: readonly string[] }, beta: { fee: string; fields: readonly string[] }) {
  setQuotePolicy(w.providerDb.alpha, { fee: alpha.fee, requiredFields: alpha.fields, quoteTtlSeconds: 600 });
  setQuotePolicy(w.providerDb.beta, { fee: beta.fee, requiredFields: beta.fields, quoteTtlSeconds: 600 });
  const store = openStore(':memory:');
  migrateBuyerStore(store);
  const { orderId } = w.newOrder(scenarioInvoice);
  const out = await runOrder({ domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store }, orderId as Hex, { keepResponses: true });
  assert.equal(out.outcome, 'SETTLEABLE');
  return { orderId, answer: JSON.parse(JSON.stringify(out)) as Record<string, any> };
}

before(async () => {
  w = await startWorld();
  alphaWins = await buy({ fee: '3000000', fields: ALLOWED }, { fee: '4000000', fields: ALLOWED });
  assert.equal(alphaWins.answer.winner, 'alpha');
  betaLabelledAlpha = await buy({ fee: '3000000', fields: [...invoiceFields] }, { fee: '3000000', fields: ALLOWED });
  assert.equal(betaLabelledAlpha.answer.winner, 'beta');
  betaLabelledAlpha.answer.winner = 'alpha';
});
after(() => w?.close());

function setUp(buyer: { orderId: string; answer: unknown }) {
  const dir = mkdtempSync(join(tmpdir(), 'run-order-commands-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'commands.log');
  writeFileSync(join(dir, 'buyer.json'), typeof buyer.answer === 'string' ? buyer.answer : JSON.stringify(buyer.answer));
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
# args: compose exec -T <service> node <script> <command> ...
input=$(cat)
echo "$4 $7" >> "${log}"
state="${dir}/state-$4.json"
key="$STUB_MODE:$4:$7"
case "$key" in
  alpha-fails:provider-alpha:set-policy|create-fails:*:create-order|buyer-fails:buyer-agent:*) echo "${MARKER} out"; echo "${MARKER} err" >&2; exit 1 ;;
  alpha-lost:provider-alpha:set-policy) printf '%s' "$input" > "$state"; echo "${MARKER} err" >&2; exit 1 ;;
  alpha-unread:provider-alpha:set-policy) printf '%s' "$input" > "$state"; exit 1 ;;
  alpha-unread:provider-alpha:show-policy) echo "${MARKER} err" >&2; exit 1 ;;
  alpha-empty:provider-alpha:set-policy|bank-empty:vault-release:set-policy|create-empty:*:create-order) exit 0 ;;
  alpha-marker:provider-alpha:set-policy|buyer-marker:buyer-agent:*) echo "${MARKER}" ;;
  alpha-other:provider-alpha:set-policy) printf '%s' "$input" > "$state"; echo '{"fee":"1","requiredFields":[]}' ;;
  alpha-ttl:provider-alpha:set-policy) printf '%s' "$input" > "$state"; printf '%s\\n' "$input" | sed 's/"quoteTtlSeconds":600/"quoteTtlSeconds":601/' ;;
  alpha-stale:provider-alpha:show-policy) echo '{"fee":"9","requiredFields":["vendor_id"],"quoteTtlSeconds":600}' ;;
  bank-nopath:vault-release:set-policy) printf '%s' "$input" > "$state"; echo '{"policyFile":""}' ;;
  bank-otherpath:vault-release:set-policy) printf '%s' "$input" > "$state"; echo '{"policyFile":"/data/vault/other-policy.json"}' ;;
  bank-unread:vault-release:show-policy) echo "${MARKER} err" >&2; exit 1 ;;
  *:vault-release:set-policy) printf '%s' "$input" > "$state"; echo '{"policyFile":"/data/vault/bank-policy.json"}' ;;
  *:*:set-policy) printf '%s' "$input" > "$state"; printf '%s\\n' "$input" ;;
  *:*:show-policy) if [ -f "$state" ]; then cat "$state"; else echo null; fi ;;
  *:*:create-order) printf '%s' "$input" > "${dir}/create-order.input"; echo '{"orderId":"${buyer.orderId}"}' ;;
  *:vault-release:show-reservation) echo '{"state":"DELIVERED","names":${JSON.stringify(ALLOWED)}}' ;;
  *:provider-alpha:deliveries) echo '{"deliveries":["stub-delivery"],"results":1}' ;;
  *:provider-beta:deliveries) echo '{"deliveries":[],"results":0}' ;;
  blind-scan:vault-release:scan) echo '{"hits":[]}' ;;
  *:vault-release:scan) case "$input" in "${scenarioInvoice.vendor_id}") echo '{"hits":["value of vendor_id"]}' ;; *stub-delivery*) echo '{"hits":${JSON.stringify(ALLOWED.flatMap((name) => [`value of ${name}`, `value salt of ${name}`]).sort())}}' ;; *) echo '{"hits":[]}' ;; esac ;;
  *:buyer-agent:*) cat "${dir}/buyer.json" ;;
  *) echo '{}' ;;
esac
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const domain = alphaWins.answer.bundle.domain;
  const deployment = join(dir, 'deployment');
  mkdirSync(deployment);
  const manifest = join(deployment, 'manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({
      chainId: domain.chainId, settlementVault: domain.verifyingContract, mockUSDC: `0x${'6'.repeat(40)}`, paymentTokenDecimals: 6,
      bankAuthority: w.pinned.bankAuthority, releaseAuthority: w.pinned.releaseAuthority, buyerAgent: w.pinned.buyerAgent, providers: pinsOf(w.pinned),
    }),
  );
  return { dir, bin, deployment, runs: join(dir, 'runs'), log };
}

function run(mode: string, options: { buyer?: { orderId: string; answer: unknown }; invoice?: string; out?: (dir: string) => string; rpc?: string; contractsOut?: string; scenario?: string } = {}) {
  const s = setUp(options.buyer ?? alphaWins);
  const extra = options.invoice === undefined ? [] : ['--invoice', options.invoice];
  const out = options.out?.(s.dir) ?? s.runs;
  const r = spawnSync(process.execPath, [script, options.scenario ?? 'order4', '--deployment', s.deployment, '--contracts-out', options.contractsOut ?? contractsOut, '--out', out, '--rpc', options.rpc ?? 'http://127.0.0.1:9', ...extra], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: mode },
    encoding: 'utf8',
  });
  const commands = existsSync(s.log) ? readFileSync(s.log, 'utf8').trim().split('\n') : [];
  return { ...r, files: existsSync(s.runs) ? readdirSync(s.runs, { recursive: true }) : [], commands, dir: s.dir };
}

/**
 * run as an asynchronous child, so a recording endpoint in this process keeps answering while the
 * child runs: every request the child sends is received and recorded before the child exits, and
 * the record is read only after that. (A synchronous spawn would block this event loop, so a request
 * could not be recorded until after the assertion.)
 */
async function runAsync(mode: string, options: { out?: (dir: string) => string; rpc: string; contractsOut?: string; editManifest?: (m: Record<string, any>) => void }) {
  const s = setUp(alphaWins);
  if (options.editManifest !== undefined) {
    const path = join(s.deployment, 'manifest.json');
    const m = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    options.editManifest(m);
    writeFileSync(path, JSON.stringify(m));
  }
  const out = options.out?.(s.dir) ?? s.runs;
  const child = spawn(process.execPath, [script, 'order4', '--deployment', s.deployment, '--contracts-out', options.contractsOut ?? contractsOut, '--out', out, '--rpc', options.rpc], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: mode },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const status = await new Promise<number | null>((ok) => child.on('close', ok));
  const commands = existsSync(s.log) ? readFileSync(s.log, 'utf8').trim().split('\n') : [];
  return { status, stdout, stderr, files: existsSync(s.runs) ? readdirSync(s.runs, { recursive: true }) : [], commands, dir: s.dir };
}

/** A JSON-RPC endpoint that records every method asked of it and answers each with an error; close waits for it to stop. */
async function recordingRpc(): Promise<{ url: string; methods: string[]; close: () => Promise<void> }> {
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string } | { method?: string }[];
      for (const m of Array.isArray(body) ? body : [body]) methods.push(String(m.method));
    } catch {
      methods.push('unreadable');
    }
    res.writeHead(500).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    methods,
    close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}

// The control for every "no chain request" assertion below: a run that does reach the chain (the
// stubbed containers succeed, so settle reads the chain ID) is recorded, so an empty record means
// that nothing was asked, not that the recorder missed it.
test('the recording endpoint records what the child asks: a run that reaches settle records at least eth_chainId', async () => {
  const rpc = await recordingRpc();
  try {
    const r = await runAsync('ok', { rpc: rpc.url });
    // The endpoint is closed, and every request it received recorded, before the record is read.
    await rpc.close();
    assert.notEqual(r.status, 0);
    assert.ok(rpc.methods.includes('eth_chainId'), `recorded: ${rpc.methods.join(', ')}`);
  } finally {
    await rpc.close();
  }
});

// The run directory's root is staged, and the run directory checked to be free, before settleOrder is
// sent: an --out that cannot hold the run files stops the run with nothing asked of the chain.
for (const [what, out, ran] of [
  ['an --out that is a regular file', (dir: string) => { const p = join(dir, 'out-file'); writeFileSync(p, 'kept\n'); return p; }, 0],
  ['an --out under a regular file', (dir: string) => { const p = join(dir, 'out-file'); writeFileSync(p, 'kept\n'); return join(p, 'runs'); }, 0],
  ['an --out whose run directory for the order already exists', (dir: string) => { const p = join(dir, 'runs'); mkdirSync(join(p, `order4-${alphaWins.orderId}`), { recursive: true }); return p; }, 7],
] as const) {
  test(`${what}: stops at "output directory" with no RPC request, so the relayer nonce cannot change, and runs ${ran} container commands`, async () => {
    const rpc = await recordingRpc();
    try {
      const r = await runAsync('ok', { out, rpc: rpc.url });
      // The endpoint is closed, and every request it received recorded, before the record is read.
      await rpc.close();
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /^run-order order4: output directory: /);
      assert.deepEqual(r.commands, ALL.slice(0, ran));
      assert.deepEqual(rpc.methods, [], 'a request reached the chain');
    } finally {
      await rpc.close();
    }
  });
}

// Every manifest address slot, in every malformed form, stops run-order at "manifest", before any
// container command or chain request: the manifest is read by the verifier's parser, whose addresses
// go through the one strict reader. The endpoint is closed before its record is read.
for (const [slot, edit] of MANIFEST_SLOTS) {
  for (const [form, value] of ADDRESS_FORMS) {
    test(`a manifest with ${slot} as ${form}: exit 1 at "manifest", no container command and no chain request`, async () => {
      const rpc = await recordingRpc();
      let r: Awaited<ReturnType<typeof runAsync>>;
      try {
        r = await runAsync('ok', { rpc: rpc.url, editManifest: (m) => edit(m, value) });
      } finally {
        await rpc.close();
      }
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /^run-order order4: manifest: /);
      assert.ok(!r.stderr.includes(ADDRESS_MARKER), 'the marker was printed');
      assert.deepEqual(r.commands, [], 'a container command ran');
      assert.deepEqual(rpc.methods, [], 'a request reached the chain');
    });
  }
}

const ALL = [
  'provider-alpha set-policy', 'provider-alpha show-policy', 'provider-beta set-policy', 'provider-beta show-policy',
  'vault-release set-policy', 'vault-release show-policy', 'vault-release create-order', 'buyer-agent run-order',
];
const THROUGH_HOLDINGS = [...ALL, 'vault-release scan', 'buyer-agent cat /data/buyer/*', 'buyer-agent ', 'vault-release scan', 'vault-release show-reservation', 'provider-alpha deliveries', 'vault-release scan', 'provider-beta deliveries', 'vault-release scan', 'vault-release scan', 'vault-release scan'];
const lost = (why: string) => `the set-policy answer is unusable (${why}); `;

for (const [mode, said, ran] of [
  ['alpha-fails', `provider-alpha set-policy: ${lost('the container command exited 1')}the policy read back is none`, 2],
  ['alpha-unread', `provider-alpha set-policy: ${lost('the container command exited 1')}the policy cannot be read back (the container command exited 1), so its state is unknown`, 2],
  ['alpha-empty', `provider-alpha set-policy: ${lost('the answer is empty')}the policy read back is none`, 2],
  ['alpha-marker', `provider-alpha set-policy: ${lost('the answer is not JSON')}the policy read back is none`, 2],
  ['alpha-other', 'provider-alpha set-policy: the acknowledgement is not the policy set', 2],
  ['alpha-ttl', 'provider-alpha set-policy: the acknowledgement is not the policy set', 2],
  ['alpha-stale', 'provider-alpha set-policy: the policy read back is not the one set', 2],
  ['bank-empty', `bank set-policy: ${lost('the answer is empty')}the policy read back is none`, 6],
  ['bank-nopath', 'bank set-policy: the acknowledgement is not the policy set', 6],
  ['bank-otherpath', 'bank set-policy: the acknowledgement is not the policy set', 6],
  ['bank-unread', 'bank set-policy: the policy cannot be read back (the container command exited 1), so its state is unknown', 6],
  ['create-fails', 'create-order: the container command exited 1', 7],
  ['create-empty', 'create-order: the answer is empty', 7],
  ['buyer-fails', 'buyer run-order: the container command exited 1', 8],
  ['buyer-marker', 'buyer run-order: the answer is not JSON', 8],
] as const) {
  test(`${mode}: stops at "${said}", nothing printed on stdout, no run file, no later command, no container output on the host`, () => {
    const r = run(mode);
    assert.notEqual(r.status, 0, 'run-order exited 0');
    assert.equal(r.stdout, '', 'a result was printed');
    assert.deepEqual(r.files, [], 'a run file was written');
    assert.equal(r.stderr, `run-order order4: ${said}\n`);
    assert.deepEqual(r.commands, ALL.slice(0, ran), 'the commands run');
    assert.ok(!(r.stdout + r.stderr).includes(MARKER), 'container output reached the host');
  });
}

test('a set-policy answer lost after the policy was written: the read-back confirms it and the run goes on to the chain', () => {
  const r = run('alpha-lost');
  assert.deepEqual(r.commands, THROUGH_HOLDINGS);
  assert.match(r.stderr, /^run-order order4: settle: /);
  assert.ok(!r.stderr.includes(MARKER), 'container output reached the host');
});

test('a bundle that passes every pre-settle check reaches the chain step (the control for the stops below)', () => {
  const r = run('ok');
  assert.deepEqual(r.commands, THROUGH_HOLDINGS);
  assert.match(r.stderr, /^run-order order4: settle: /);
});

test('a bundle whose signed acceptance selects beta, labelled alpha by the buyer, stops at the pre-settle checks with winner failed', () => {
  const r = run('ok', { buyer: betaLabelledAlpha });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.files, []);
  assert.equal(r.stderr, 'run-order order4: pre-settle checks: failed: winner\n');
});

for (const [what, edit, part] of [
  ['a bank status outside the fixed set', (a: any) => { a.bankStatus = MARKER; }, 'bankStatus'],
  ['no bank status', (a: any) => { delete a.bankStatus; }, 'outcome'],
] as const) {
  test(`a buyer answer with ${what} stops at "buyer run-order", without quoting it`, () => {
    const answer = structuredClone(alphaWins.answer);
    edit(answer);
    const r = run('ok', { buyer: { orderId: alphaWins.orderId, answer } });
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, '');
    assert.deepEqual(r.files, []);
    assert.equal(r.stderr, `run-order order4: buyer run-order: the answer is not a valid outcome (${part})\n`);
    assert.deepEqual(r.commands, ALL);
  });
}

test('a buyer answer holding a key twice with different values, which verifyctl\'s parser refuses, stops at "buyer run-order" before any check uses either value', () => {
  const text = JSON.stringify(alphaWins.answer);
  const twice = text.replace('"winner":"alpha"', '"winner":"beta","winner":"alpha"');
  assert.notEqual(twice, text, 'the fixture holds no second key');
  const r = run('ok', { buyer: { orderId: alphaWins.orderId, answer: twice } });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.files, []);
  assert.equal(r.stderr, 'run-order order4: buyer run-order: the answer is not JSON as verifyctl reads it\n');
  assert.deepEqual(r.commands, ALL);
});

test('a buyer answer holding a fraction, which the strict reader accepts and verifyctl\'s reader refuses, stops at "buyer run-order" before any check uses it', () => {
  const text = JSON.stringify(alphaWins.answer);
  const fraction = text.replace('"winner":"alpha"', '"winner":"alpha","note":1.5');
  assert.notEqual(fraction, text, 'the fixture holds no winner');
  const r = run('ok', { buyer: { orderId: alphaWins.orderId, answer: fraction } });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.files, []);
  assert.equal(r.stderr, 'run-order order4: buyer run-order: the answer is not JSON as verifyctl reads it\n');
  assert.deepEqual(r.commands, ALL);
});

test('an audit bundle holding an invoice value stops at the pre-settle checks, without printing the value or writing a file', () => {
  const answer = structuredClone(alphaWins.answer);
  answer.bundle.decisionRationale = `${answer.bundle.decisionRationale}; ${VALUE}`;
  const r = run('ok', { buyer: { orderId: alphaWins.orderId, answer } });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.files, []);
  assert.equal(r.stderr, 'run-order order4: pre-settle checks: failed: bundleHoldsNoValue\n');
  assert.ok(!r.stderr.includes(VALUE), 'the invoice value was printed');
});

const invoiceFile = (text: string) => {
  const path = join(mkdtempSync(join(tmpdir(), 'run-order-invoice-')), 'invoice.json');
  writeFileSync(path, text);
  return path;
};

for (const [what, text, said] of [
  ['a malformed --invoice', `{"vendor_name": "${MARKER}",`, 'the file is not JSON'],
  ['an invoice that is JSON but not an invoice', JSON.stringify({ vendor_name: MARKER }), 'the file is not a valid invoice'],
  ['an invoice holding an unpaired surrogate', JSON.stringify({ ...scenarioInvoice, vendor_name: `${MARKER} \ud800` }), 'the file is not a valid invoice'],
  ['an invoice holding a one-digit quantity', JSON.stringify({ ...scenarioInvoice, internal_risk_note: MARKER, line_items: [{ description: 'Refrigerated pallet haul', quantity: 3, unit_price: '6150.25' }] }), 'the invoice holds values too short to scan for: value of line_items[0] entry 1'],
  ['an invoice whose line item key is an invoice value, holding a value too short to scan', JSON.stringify({ ...scenarioInvoice, line_items: [{ [VALUE]: 'x', description: 'Refrigerated pallet haul', quantity: '3 pallets', unit_price: '6150.25' }] }), 'the invoice holds values too short to scan for: value of line_items[0] entry 0'],
  ['an invoice holding an integer beyond the safe range', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"BIG"', '9007199254740993'), 'the file holds a number that does not read back exactly'],
  ['an invoice holding 1000000000000000100, whose double is written as those digits', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"BIG"', '1000000000000000100'), 'the file holds a number that does not read back exactly'],
  ['an invoice holding a line item member twice, the earlier one written with a trailing zero', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"quantity":"BIG"', '"quantity":1200.0,"quantity":1300'), 'the file holds a number that does not read back exactly'],
  ['an invoice holding a line item member twice', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"quantity":"BIG"', '"quantity":1200,"quantity":1300'), 'the file holds a member name twice'],
  ['an invoice holding a top-level member twice', JSON.stringify(scenarioInvoice).replace(/^\{/, `{"vendor_name":"${MARKER}",`), 'the file holds a member name twice'],
  ['an invoice holding a quantity written 1e+23', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"BIG"', '1e+23'), 'the file holds a number that does not read back exactly'],
  ['an invoice holding a quantity written 1.0e3', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"BIG"', '1.0e3'), 'the file holds a number that does not read back exactly'],
  ['an invoice holding a quantity written 1E2', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"BIG"', '1E2'), 'the file holds a number that does not read back exactly'],
  ['an invoice holding a number written with a trailing zero', JSON.stringify({ ...scenarioInvoice, line_items: [{ description: 'Refrigerated pallet haul', quantity: 'BIG', unit_price: '6150.25' }] }).replace('"BIG"', '3000.50'), 'the file holds a number that does not read back exactly'],
] as const) {
  test(`${what} is refused before any command runs, without quoting it`, () => {
    const r = run('ok', { invoice: invoiceFile(text) });
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `run-order order4: invoice: ${said}\n`);
    assert.deepEqual(r.commands, []);
    assert.ok(!r.stderr.includes(VALUE) && !r.stderr.includes(MARKER), 'the invoice was quoted');
  });
}

for (const [what, args] of [
  ['an unknown option holding a value', ['order4', `--${MARKER}`]],
  ['an unknown option with a value after it', ['order4', '--token', MARKER]],
  ['an --rpc that is not an http or https URL', ['order4', '--rpc', `ftp://${MARKER}@127.0.0.1/`]],
] as const) {
  test(`${what}: exit 2 with the usage line, before any command, without quoting the argument`, () => {
    const s = setUp(alphaWins);
    const r = spawnSync(process.execPath, [script, ...args, '--deployment', s.deployment], { env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: 'ok' }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `${USAGE}\n`);
    assert.ok(!existsSync(s.log), 'a command ran');
  });
}

test('no --deployment: exit 2 with the usage line, before any command', () => {
  const s = setUp(alphaWins);
  const r = spawnSync(process.execPath, [script, 'order4'], { env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: 'ok' }, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `${USAGE}\n`);
  assert.ok(!existsSync(s.log), 'a command ran');
});

test('create-order receives the JSON of the checked invoice', () => {
  const r = run('ok');
  assert.deepEqual(JSON.parse(readFileSync(join(r.dir, 'create-order.input'), 'utf8')), scenarioInvoice);
});

test('a settlement whose receipt shows a revert: the signed transaction hash is printed on stdout before the broadcast, the run stops at settle, and no run file is written', { timeout: 60_000 }, async () => {
  const s = setUp(alphaWins);
  const answer = (method: string, params: unknown[]): unknown => {
    const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
    const h = (c: string) => `0x${c.repeat(64)}`;
    const completedAt = BigInt(parseSigned('VerificationResult', alphaWins.answer.bundle.records.result).message.completedAt);
    if (method === 'eth_chainId') return hex(alphaWins.answer.bundle.domain.chainId);
    if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_getBlockByNumber') {
      return {
        number: '0x10', hash: h('a'), parentHash: h('0'), timestamp: hex(completedAt), baseFeePerGas: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', difficulty: '0x0', extraData: '0x',
        logsBloom: `0x${'0'.repeat(512)}`, miner: `0x${'0'.repeat(40)}`, mixHash: h('0'), nonce: '0x0000000000000000', receiptsRoot: h('0'), sha3Uncles: h('0'), size: '0x1',
        stateRoot: h('0'), totalDifficulty: '0x0', transactions: [], transactionsRoot: h('0'), uncles: [],
      };
    }
    if (method === 'eth_call') return '0x';
    if (method === 'eth_estimateGas') return '0x30000';
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_maxPriorityFeePerGas' || method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_sendRawTransaction') return keccak256(params[0] as Hex);
    if (method === 'eth_getTransactionReceipt') {
      return {
        transactionHash: params[0], transactionIndex: '0x0', blockHash: h('a'), blockNumber: '0x10', from: `0x${'1'.repeat(40)}`, to: alphaWins.answer.bundle.domain.verifyingContract,
        cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null, logs: [], logsBloom: `0x${'0'.repeat(512)}`, status: '0x0', type: '0x2',
      };
    }
    return undefined;
  };
  let sent = '';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params: unknown[] };
    if (r.method === 'eth_sendRawTransaction') sent = r.params[0] as string;
    const result = answer(r.method, r.params);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'unsupported' } } : { jsonrpc: '2.0', id: r.id, result }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  try {
    const rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const child = spawn(process.execPath, [script, 'order4', '--deployment', s.deployment, '--contracts-out', contractsOut, '--out', s.runs, '--rpc', rpc], {
      env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, STUB_MODE: 'ok' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const status = await new Promise<number | null>((ok) => child.on('close', ok));
    assert.notEqual(sent, '', 'nothing was broadcast');
    assert.equal(status, 1);
    assert.deepEqual(stdout.trim().split('\n').map((l) => JSON.parse(l)), [{ scenario: 'order4', orderId: alphaWins.orderId, settlementTx: keccak256(sent as Hex) }]);
    assert.equal(stderr, 'run-order order4: settle: failed (Error)\n');
    assert.deepEqual(readdirSync(s.runs), [], 'a run file or a staging directory was left');
  } finally {
    server.close();
  }
});

// Every vault entry the runner uses is checked in full against its pinned form before anything is
// asked of the containers or the chain: a missing entry, another input type, another output type or
// state mutability, a changed indexed flag on OrderSettled, or a renamed or retyped settleOrder tuple
// component stops the run at "contracts", so no settlement is broadcast that could not be read back
// and decoded as the contract emits it.
type Entry = { type: string; name?: string; inputs?: Param[]; outputs?: Param[]; stateMutability?: string };
type Param = { name: string; type: string; indexed?: boolean; components?: Param[] };
const SETTLE = toFunctionSignature(PINNED.SettlementVault.settleOrder);
const EVENT = toEventSignature(PINNED.SettlementVault.OrderSettled);
const onEntry = (type: string, name: string, f: (e: Entry) => void) => (abi: Entry[]) => {
  const copy = JSON.parse(JSON.stringify(abi)) as Entry[];
  const e = copy.find((x) => x.type === type && x.name === name);
  assert.ok(e !== undefined, `the ABI has no ${type} ${name}`);
  f(e);
  return copy;
};
const eventInput = (name: string, f: (p: Param) => void) => onEntry('event', 'OrderSettled', (e) => {
  const p = e.inputs!.find((x) => x.name === name);
  assert.ok(p !== undefined);
  f(p);
});
const mandateField = (name: string, f: (p: Param) => void) => onEntry('function', 'settleOrder', (e) => {
  const p = e.inputs![0]!.components!.find((x) => x.name === 'mandate')!.components!.find((x) => x.name === 'message')!.components!.find((x) => x.name === name);
  assert.ok(p !== undefined);
  f(p);
});
for (const [what, edit, signature] of [
  ['no anchoredEvidence function', (abi: Entry[]) => abi.filter((e) => !(e.type === 'function' && e.name === 'anchoredEvidence')), 'anchoredEvidence(bytes32)'],
  ["an error sharing the settledOrders(bytes32) getter's name and argument type", (abi: Entry[]) => [...abi, { type: 'error', name: 'settledOrders', inputs: [{ name: 'orderId', type: 'bytes32' }] } as unknown as Entry], 'settledOrders(bytes32)'],
  ['an extra function', (abi: Entry[]) => [...abi, { type: 'function', name: 'extra', inputs: [], outputs: [], stateMutability: 'view' } as unknown as Entry], 'extra()'],
  ['a null entry', (abi: Entry[]) => [...abi, null as unknown as Entry], 'a null entry'],
  ['anchoredEvidence(uint256) in place of anchoredEvidence(bytes32)', onEntry('function', 'anchoredEvidence', (e) => { e.inputs![0]!.type = 'uint256'; }), 'anchoredEvidence(bytes32)'],
  ['a settledOrders that returns uint256', onEntry('function', 'settledOrders', (e) => { e.outputs![0]!.type = 'uint256'; }), 'settledOrders(bytes32)'],
  ['an anchoredEvidence that returns bytes31', onEntry('function', 'anchoredEvidence', (e) => { e.outputs![0]!.type = 'bytes31'; }), 'anchoredEvidence(bytes32)'],
  ['a settledOrders that is nonpayable, not view', onEntry('function', 'settledOrders', (e) => { e.stateMutability = 'nonpayable'; }), 'settledOrders(bytes32)'],
  ['an OrderSettled whose orderId is not indexed', eventInput('orderId', (p) => { p.indexed = false; }), EVENT],
  ['an OrderSettled whose evidenceBundleHash is also indexed', eventInput('evidenceBundleHash', (p) => { p.indexed = true; }), EVENT],
  ['an OrderSettled whose agreedFee is a uint128', eventInput('agreedFee', (p) => { p.type = 'uint128'; }), EVENT],
  ['an OrderSettled whose payoutRecipient is renamed', eventInput('payoutRecipient', (p) => { p.name = 'recipient'; }), EVENT],
  ['a settleOrder whose mandate orderId component is renamed', mandateField('orderId', (p) => { p.name = 'id'; }), SETTLE],
  ['a settleOrder whose mandate issuedAt component is a uint128', mandateField('issuedAt', (p) => { p.type = 'uint128'; }), SETTLE],
] as const) {
  test(`a vault ABI with ${what}: exit 1 at "contracts" (the entry it differs in: ${signature}), no container command and no chain request`, async () => {
    const out = mkdtempSync(join(tmpdir(), 'run-order-abi-'));
    for (const name of ['SettlementVault', 'MockUSDC']) {
      const from = join(contractsOut, `${name}.sol`, `${name}.json`);
      mkdirSync(join(out, `${name}.sol`));
      const artifact = JSON.parse(readFileSync(from, 'utf8')) as { abi: never[] };
      if (name === 'SettlementVault') artifact.abi = edit(artifact.abi) as never[];
      writeFileSync(join(out, `${name}.sol`, `${name}.json`), JSON.stringify(artifact));
    }
    const rpc = await recordingRpc();
    try {
      const r = await runAsync('ok', { rpc: rpc.url, contractsOut: out });
      // The endpoint is closed, and every request it received recorded, before the record is read.
      await rpc.close();
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, 'run-order order4: contracts: SettlementVault: the artifact ABI differs from the pinned ABI\n');
      assert.deepEqual(r.commands, [], 'a container command ran');
      assert.deepEqual(r.files, [], 'a run file was written');
      assert.deepEqual(rpc.methods, [], 'a request reached the chain');
    } finally {
      await rpc.close();
    }
  });
}

test('order3 alone refuses a scan that misses the planted invoice value', () => {
  const r = run('blind-scan', {
    scenario: 'order3',
    buyer: { orderId: alphaWins.orderId, answer: { outcome: 'NO_ELIGIBLE_PROVIDER', decisionRationale: 'none', responses: ['{}'], outboundBefore: 0, outboundAfter: 0 } },
  });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'run-order order3: holdings: scan missed the control value\n');
  assert.deepEqual(r.files, []);
});
