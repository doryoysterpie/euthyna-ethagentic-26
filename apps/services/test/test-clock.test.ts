// The test clock end to end. One offset, TEST_CLOCK_OFFSET_SECONDS, is applied to all four
// services: vault-release and both providers run here on a clock moved by the offset, and the
// buyer is the smoke buyer, a child process started with the variable set. An order runs to its
// bank status; every signed time comes from the offset clock. On a local Anvil chain the vault is
// deployed and funded, and settlement of that order reverts ResultFromFuture while the chain's block
// time is the real time. The matching block time, now plus the offset, is then set before
// settlement, and the order settles and pays the provider. The demo compose file sets no offset.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createPublicClient, createTestClient, createWalletClient, getContractAddress, http, type Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { readStoredRelease } from '../src/buyer/release-store.ts';
import { manualClock, systemClock } from '../src/clock.ts';
import { digestOf, parseSigned } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { startWorld } from './world.ts';

const OFFSET = 30n * 86_400n;
const repo = resolve(import.meta.dirname, '..', '..', '..');
const artifact = (name: string) => JSON.parse(readFileSync(join(repo, 'contracts', 'out', `${name}.sol`, `${name}.json`), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let anvil: ChildProcess;
let rpc: string;
const deployer = privateKeyToAccount(generatePrivateKey());
const tokenAddress = getContractAddress({ from: deployer.address, nonce: 0n });
const vaultAddress = getContractAddress({ from: deployer.address, nonce: 1n });

function runChild(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((ok) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => ok({ status, stdout, stderr }));
  });
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise((ok) => s.close(ok));
  return port;
}

before(async () => {
  const port = await freePort();
  rpc = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const probe = createPublicClient({ chain: foundry, transport: http(rpc) });
  for (let i = 0; ; i++) {
    try {
      await probe.getChainId();
      break;
    } catch (err) {
      if (i > 100) throw err;
      await new Promise((ok) => setTimeout(ok, 100));
    }
  }
  const offsetClock: ReturnType<typeof manualClock> = {
    nowSeconds: systemClock(OFFSET).nowSeconds,
    advance: () => {
      throw new Error('this world runs on the offset real clock');
    },
  };
  w = await startWorld({ clock: offsetClock, verifyingContract: vaultAddress });
});
after(() => {
  w?.close();
  anvil?.kill();
});

test('the demo compose file sets no test clock offset', () => {
  assert.doesNotMatch(readFileSync(join(repo, 'docker-compose.yml'), 'utf8'), /TEST_CLOCK_OFFSET_SECONDS/);
});

test('one offset on all four services, and the matching block time set before settlement: the order settles; without it settlement reverts ResultFromFuture', async () => {
  const startedAt = BigInt(Math.floor(Date.now() / 1000));
  const { orderId } = w.newOrder();

  // The buyer: the smoke buyer with the same offset, against the services directly.
  const dir = mkdtempSync(join(tmpdir(), 'test-clock-'));
  mkdirSync(join(dir, 'data', 'buyer'), { recursive: true });
  writeFileSync(join(dir, 'addresses.json'), JSON.stringify(w.pinned));
  // Started asynchronously: the vault and providers run in this process and must keep serving.
  const smoke = await runChild([join(import.meta.dirname, '..', 'scripts', 'smoke-release.ts'), orderId], {
    ...process.env,
    TEST_CLOCK_OFFSET_SECONDS: OFFSET.toString(),
    ADDRESSES_FILE: join(dir, 'addresses.json'),
    DATA_DIR: join(dir, 'data'),
    RECORD_CHAIN_ID: String(w.domain.chainId),
    RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
    BUYER_AGENT_PRIVATE_KEY: w.keys.buyer,
    VAULT_URL: w.urls.vault,
    PROVIDER_ALPHA_URL: w.urls.alpha,
    PROVIDER_BETA_URL: w.urls.beta,
  });
  assert.equal(smoke.status, 0, smoke.stdout + smoke.stderr);
  const endedAt = BigInt(Math.floor(Date.now() / 1000));

  // The five settlement records, from the stores that hold them.
  const buyerStore = openStore(join(dir, 'data', 'buyer', 'buyer.sqlite'));
  const stored = JSON.parse(readStoredRelease(buyerStore, orderId)!.body) as { quotes: unknown[]; acceptance: unknown };
  buyerStore.close();
  const mandate = readOrder(w.vaultDb, orderId)!.mandate;
  const acceptance = parseSigned('OrderAcceptance', stored.acceptance);
  const winningQuote = stored.quotes.map((q) => parseSigned('QuoteEnvelope', q)).find((q) => digestOf(w.domain, 'QuoteEnvelope', q.message) === acceptance.message.selectedQuoteHash)!;
  const releaseReceipt = parseSigned('ReleaseReceipt', JSON.parse(readReservation(w.vaultDb, orderId)!.receiptJson!));
  const { result_json } = w.vaultDb.prepare('SELECT result_json FROM payables_status WHERE order_id = ?').get(orderId) as { result_json: string };
  const result = parseSigned('VerificationResult', (JSON.parse(result_json) as { result: unknown }).result);

  // Every signed time came from the offset clock: the bank, both providers' quotes and results, the buyer.
  const times: Array<[string, bigint]> = [
    ['mandate.issuedAt', mandate.message.issuedAt],
    ['quote.quotedAt', winningQuote.message.quotedAt],
    ['acceptance.acceptedAt', acceptance.message.acceptedAt],
    ['receipt.authorizedAt', releaseReceipt.message.authorizedAt],
    ['receipt.releasedAt', releaseReceipt.message.releasedAt],
    ['result.completedAt', result.message.completedAt],
  ];
  for (const [name, t] of times) assert.ok(t >= startedAt + OFFSET && t <= endedAt + OFFSET, `${name} ${t} is not in ${startedAt + OFFSET}..${endedAt + OFFSET}`);

  // The chain: deploy the token and the vault, fund the vault with the fee.
  const wallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpc) });
  const chain = createPublicClient({ chain: foundry, transport: http(rpc) });
  const testClient = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpc) });
  await testClient.setBalance({ address: deployer.address, value: 10n ** 20n });
  const usdc = artifact('MockUSDC');
  const vault = artifact('SettlementVault');
  await chain.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: usdc.abi, bytecode: usdc.bytecode.object }) });
  await chain.waitForTransactionReceipt({
    hash: await wallet.deployContract({ abi: vault.abi, bytecode: vault.bytecode.object, args: [w.pinned.bankAuthority, w.pinned.releaseAuthority, tokenAddress] }),
  });
  await chain.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: tokenAddress, abi: usdc.abi, functionName: 'mint', args: [vaultAddress, acceptance.message.agreedFee] }) });

  const envelope = { mandate, winningQuote, acceptance, releaseReceipt, result };
  const settle = { account: deployer, address: vaultAddress, abi: vault.abi, functionName: 'settleOrder', args: [envelope] } as const;

  // The block time is the real time: the result is from the future.
  await assert.rejects(chain.simulateContract(settle), /ResultFromFuture/);

  // The matching block time, then settlement.
  await testClient.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000)) + OFFSET });
  const receipt = await chain.waitForTransactionReceipt({ hash: await wallet.writeContract(settle) });
  assert.equal(receipt.status, 'success');
  assert.equal(await chain.readContract({ address: vaultAddress, abi: vault.abi, functionName: 'settledOrders', args: [orderId] }), true);
  assert.equal(
    await chain.readContract({ address: tokenAddress, abi: usdc.abi, functionName: 'balanceOf', args: [acceptance.message.payoutRecipient] }),
    acceptance.message.agreedFee,
  );
});
