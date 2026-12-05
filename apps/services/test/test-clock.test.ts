// The test clock end to end, with each service reading its own setting. vault-release and both
// providers run as their own processes from src/main.ts, and bankctl, providerctl and the smoke buyer
// as theirs, each started with TEST_CLOCK_OFFSET_SECONDS set; nothing shares a clock object. An
// order runs to its bank status, and every signed time is checked against the offset clock by the
// service that signed it: the bank's issuedAt, alpha's and beta's quotedAt each, the buyer's
// acceptedAt and requestedAt, the release service's authorizedAt and releasedAt, and the selected
// provider's ackedAt and completedAt. On a local Anvil chain the vault is deployed and funded, and
// settlement of that order reverts ResultFromFuture while the chain's block time is the real time.
// The matching block time, now plus the offset, is then set before settlement, and the order
// settles and pays the provider. The demo compose file sets no offset.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { createPublicClient, createTestClient, createWalletClient, getContractAddress, http, type Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { readStoredRelease } from '../src/buyer/release-store.ts';
import { digestOf, parseSigned } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, fixture } from './world.ts';

const OFFSET = 30n * 86_400n;
const repo = fileURLToPath(new URL('../../../', import.meta.resolve('@euthyna/shared')));
const artifact = (name: string) => JSON.parse(readFileSync(join(repo, 'contracts', 'out', `${name}.sol`, `${name}.json`), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };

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
  await startServices();
});
after(() => {
  for (const c of services) c.kill();
  anvil?.kill();
});

// ---------------------------------------------------------------------------------------------
// Four services as separate processes, each started with the offset unless `withoutOffset` names it.

const keys = { bank: generatePrivateKey(), release: generatePrivateKey(), buyer: generatePrivateKey(), alpha: generatePrivateKey(), beta: generatePrivateKey() };
const pinned = {
  bankAuthority: privateKeyToAddress(keys.bank),
  releaseAuthority: privateKeyToAddress(keys.release),
  buyerAgent: privateKeyToAddress(keys.buyer),
  providers: {
    alpha: { signer: privateKeyToAddress(keys.alpha), payout: privateKeyToAddress(generatePrivateKey()) },
    beta: { signer: privateKeyToAddress(keys.beta), payout: privateKeyToAddress(generatePrivateKey()) },
  },
};
const src = (f: string) => join(import.meta.dirname, '..', 'src', f);
const dataRoot = mkdtempSync(join(tmpdir(), 'test-clock-'));
const addressesFile = join(dataRoot, 'addresses.json');
const services: ChildProcess[] = [];
const urls = { vault: '', alpha: '', beta: '' };
/** Services started without the offset, for the check that each service's own setting is read. */
const withoutOffset = new Set((process.env.TEST_CLOCK_WITHOUT_OFFSET ?? '').split(',').filter(Boolean));

function envFor(name: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATA_DIR: dataRoot,
    ADDRESSES_FILE: addressesFile,
    RECORD_CHAIN_ID: '31337',
    RECORD_VERIFYING_CONTRACT: vaultAddress,
    ...extra,
  };
  if (withoutOffset.has(name)) delete env.TEST_CLOCK_OFFSET_SECONDS;
  else env.TEST_CLOCK_OFFSET_SECONDS = OFFSET.toString();
  return env;
}

function ctl(name: string, script: string, args: string[], input: unknown, extra: NodeJS.ProcessEnv) {
  const r = spawnSync(process.execPath, [src(script), ...args], { input: JSON.stringify(input), encoding: 'utf8', env: envFor(name, extra) });
  assert.equal(r.status, 0, `${script} ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

async function startServices(): Promise<void> {
  for (const dir of ['vault', 'buyer', 'provalpha', 'provbeta']) mkdirSync(join(dataRoot, dir), { recursive: true });
  writeFileSync(addressesFile, JSON.stringify(pinned));
  const ports = { vault: await freePort(), alpha: await freePort(), beta: await freePort() };
  for (const k of ['vault', 'alpha', 'beta'] as const) urls[k] = `http://127.0.0.1:${ports[k]}`;
  ctl('alpha', 'provider/providerctl.ts', ['set-policy'], { fee: '3000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 }, { SERVICE_ROLE: 'provider-alpha' });
  ctl('beta', 'provider/providerctl.ts', ['set-policy'], { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 }, { SERVICE_ROLE: 'provider-beta' });
  const start = (name: string, extra: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, [src('main.ts')], { env: envFor(name, extra), stdio: 'ignore' });
    services.push(child);
  };
  start('vault', { SERVICE_ROLE: 'vault-release', PORT: String(ports.vault), BANK_AUTHORITY_PRIVATE_KEY: keys.bank, RELEASE_AUTHORITY_PRIVATE_KEY: keys.release, PROVIDER_ALPHA_URL: urls.alpha, PROVIDER_BETA_URL: urls.beta });
  start('alpha', { SERVICE_ROLE: 'provider-alpha', PORT: String(ports.alpha), PROVIDER_SIGNER_PRIVATE_KEY: keys.alpha });
  start('beta', { SERVICE_ROLE: 'provider-beta', PORT: String(ports.beta), PROVIDER_SIGNER_PRIVATE_KEY: keys.beta });
  for (const url of Object.values(urls)) {
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`${url}/health`)).ok) break;
      } catch (err) {
        if (i > 200) throw err;
      }
      await new Promise((ok) => setTimeout(ok, 50));
    }
  }
}

test('the demo compose file sets no test clock offset', () => {
  assert.doesNotMatch(readFileSync(join(repo, 'docker-compose.yml'), 'utf8'), /TEST_CLOCK_OFFSET_SECONDS/);
});

test('one offset on all four services, and the matching block time set before settlement: the order settles; without it settlement reverts ResultFromFuture', async () => {
  const startedAt = BigInt(Math.floor(Date.now() / 1000));
  const bank = { BANK_AUTHORITY_PRIVATE_KEY: keys.bank, BANK_POLICY_FILE: join(dataRoot, 'vault', 'bank-policy.json') };
  ctl('bank', 'vault/bankctl.ts', ['set-policy'], { allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 }, bank);
  const { orderId } = JSON.parse(ctl('bank', 'vault/bankctl.ts', ['create-order'], fixture.invoice, bank)) as { orderId: Hex };

  // The buyer: the smoke buyer, against the three services.
  const smoke = await runChild([join(import.meta.dirname, '..', 'scripts', 'smoke-release.ts'), orderId], envFor('buyer', {
    BUYER_AGENT_PRIVATE_KEY: keys.buyer,
    VAULT_URL: urls.vault,
    PROVIDER_ALPHA_URL: urls.alpha,
    PROVIDER_BETA_URL: urls.beta,
  }));
  assert.equal(smoke.status, 0, smoke.stdout + smoke.stderr);
  const endedAt = BigInt(Math.floor(Date.now() / 1000));

  // The signed records, from the stores that hold them.
  const buyerStore = openStore(join(dataRoot, 'buyer', 'buyer.sqlite'));
  const stored = JSON.parse(readStoredRelease(buyerStore, orderId)!.body) as { quotes: unknown[]; acceptance: unknown; releaseRequest: unknown };
  buyerStore.close();
  const vaultDb = openStore(join(dataRoot, 'vault', 'vault.sqlite'));
  const mandate = readOrder(vaultDb, orderId)!.mandate;
  const reservation = readReservation(vaultDb, orderId)!;
  const { result_json } = vaultDb.prepare('SELECT result_json FROM payables_status WHERE order_id = ?').get(orderId) as { result_json: string };
  vaultDb.close();
  const acceptance = parseSigned('OrderAcceptance', stored.acceptance);
  const request = parseSigned('ReleaseRequest', stored.releaseRequest);
  const quotes = stored.quotes.map((q) => parseSigned('QuoteEnvelope', q));
  const quoteOf = (name: 'alpha' | 'beta') => quotes.find((q) => q.message.providerSigner === pinned.providers[name].signer)!;
  const domain = { name: 'SettlementVault', version: '1', chainId: 31337, verifyingContract: vaultAddress } as const;
  const winningQuote = quotes.find((q) => digestOf(domain, 'QuoteEnvelope', q.message) === acceptance.message.selectedQuoteHash)!;
  assert.equal(winningQuote.message.providerSigner, pinned.providers.alpha.signer, 'alpha, the lower fee, was not chosen');
  const releaseReceipt = parseSigned('ReleaseReceipt', JSON.parse(reservation.receiptJson!));
  const ack = parseSigned('DeliveryAck', JSON.parse(reservation.ackJson!));
  const result = parseSigned('VerificationResult', (JSON.parse(result_json) as { result: unknown }).result);

  // Every signed time, by the service that signed it, came from that service's offset clock.
  const times: Array<[string, bigint]> = [
    ['bank: mandate.issuedAt', mandate.message.issuedAt],
    ['alpha: quote.quotedAt', quoteOf('alpha').message.quotedAt],
    ['beta: quote.quotedAt', quoteOf('beta').message.quotedAt],
    ['buyer: acceptance.acceptedAt', acceptance.message.acceptedAt],
    ['buyer: releaseRequest.requestedAt', request.message.requestedAt],
    ['vault: receipt.authorizedAt', releaseReceipt.message.authorizedAt],
    ['vault: receipt.releasedAt', releaseReceipt.message.releasedAt],
    ['alpha: deliveryAck.ackedAt', ack.message.ackedAt],
    ['alpha: result.completedAt', result.message.completedAt],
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
    hash: await wallet.deployContract({ abi: vault.abi, bytecode: vault.bytecode.object, args: [pinned.bankAuthority, pinned.releaseAuthority, tokenAddress] }),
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
