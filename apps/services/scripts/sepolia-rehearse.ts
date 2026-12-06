// Sepolia deployment and settlement run, end to end, against a fork of Sepolia or Sepolia itself:
//
//   pnpm sepolia:rehearse            fork: FORK_RPC_URL names a Sepolia RPC to fork from. Anvil runs the
//                                    fork locally with chain id 11155111; the deployer and the relayer
//                                    are throwaway keys made in this process and funded on the fork from
//                                    Anvil's first unlocked account.
//   pnpm sepolia:rehearse --live     Sepolia: SEPOLIA_RPC_URL (up to three URLs, comma-separated; the
//                                    deploy uses the first), DEPLOYER_PRIVATE_KEY and RELAYER_PRIVATE_KEY,
//                                    each funded with Sepolia ETH.
//
// Steps: deploy MockUSDC and SettlementVault with contracts/script/DeploySepolia.s.sol for the role and
// payout addresses in docker/addresses.json; read back the vault's MockUSDC balance; record the mint
// transaction; point docker/chain.env at the new vault; restart the compose stack; run Order #1 and
// Order #4 through run-order.ts; run verifyctl Stages 1 to 3 and decode the calldata of each settlement.
// Writes everything under --out (default apps/services/out/sepolia-<fork|live>/) and a summary.json;
// exits 1 if a step fails. Keys and RPC URLs come only from the environment and are never printed or
// written. COMPOSE_PROJECT_NAME (default euthyna-lane-a; `euthyna` is refused) and EUTHYNA_IMAGE
// (default euthyna-services:lane-a) choose the stack; CONTRACTS_DIR and VERIFYCTL as in acceptance.ts.

import { parseStrictJson } from '../src/chain/strict-json.ts';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createPublicClient, erc20Abi, http, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { orderSettled, redact, secretsOf, verifyPassed, writeAtomic } from '../src/chain/rehearse.ts';

const servicesDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(servicesDir, '..', '..');
const { values } = parseArgs({ options: { live: { type: 'boolean', default: false }, out: { type: 'string' }, replay: { type: 'boolean' } } });
const mode = values.live ? 'live' : 'fork';
const outDir = resolve(values.out ?? join(servicesDir, 'out', `sepolia-${mode}`));
const contractsDir = resolve(process.env.CONTRACTS_DIR ?? join(repoRoot, 'contracts'));
const verifyctl = resolve(process.env.VERIFYCTL ?? join(repoRoot, 'packages', 'verifier', 'bin', 'verifyctl.js'));
if (values.replay) {
  if (values.live) throw new Error('choose one rehearsal mode');
  const upstream = process.env.FORK_RPC_URL;
  if (!upstream) throw new Error('FORK_RPC_URL is required');
  const { replayFork, ReplayError } = await import('./sepolia-fork-replay.ts');
  try {
    await replayFork(upstream, join(repoRoot, 'apps/web/public/evidence'), verifyctl, outDir);
  } catch (error) {
    console.error(error instanceof ReplayError ? error.message : 'fork rehearsal failed');
    process.exit(1);
  }
  process.exit(0);
}
const project = process.env.COMPOSE_PROJECT_NAME ?? 'euthyna-lane-a';
const image = process.env.EUTHYNA_IMAGE ?? 'euthyna-services:lane-a';
if (project === 'euthyna') throw new Error('this run does not use the compose project `euthyna`');
const SEPOLIA = 11155111;
const MINTED = 1_000_000_000n;

// Everything the run is given is checked before it writes anything.
const need = mode === 'fork' ? ['FORK_RPC_URL'] : ['SEPOLIA_RPC_URL', 'DEPLOYER_PRIVATE_KEY', 'RELAYER_PRIVATE_KEY'];
const absent = need.filter((n) => (process.env[n] ?? '') === '');
if (absent.length > 0) {
  console.error(`sepolia ${mode}: ${absent.join(', ')} required in ${mode} mode; nothing was run`);
  process.exit(1);
}
if (mode === 'live') {
  const count = process.env.SEPOLIA_RPC_URL!.split(',').filter((u) => u.trim() !== '').length;
  const badKeys = ['DEPLOYER_PRIVATE_KEY', 'RELAYER_PRIVATE_KEY'].filter((n) => !/^0x[0-9a-fA-F]{64}$/.test(process.env[n]!));
  if (count < 1 || count > 3 || badKeys.length > 0) {
    console.error(`sepolia live: ${count < 1 || count > 3 ? 'SEPOLIA_RPC_URL must hold one to three URLs' : `${badKeys.join(', ')} must be 0x and 64 hexadecimal digits`}; nothing was run`);
    process.exit(1);
  }
}

// Every line printed and every summary saved passes through redact(): no RPC URL or key reaches the output.
const secrets = secretsOf(process.env);
interface Step { step: string; ok: boolean; summary: string }
const steps: Step[] = [];
const note = (step: string, ok: boolean, summary: string) => {
  const said = redact(summary, secrets);
  steps.push({ step, ok, summary: said });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}: ${said}`);
};

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? repoRoot, env: opts.env ?? process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
  });
}

async function rpcCall(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  let body: { result?: unknown; error?: { code?: unknown } };
  try {
    body = (parseStrictJson(await res.text())) as typeof body;
  } catch {
    throw new Error(`${method}: the answer is not JSON`);
  }
  if (body.error) throw new Error(`${method}: JSON-RPC error ${String(body.error.code)}`);
  return body.result;
}

async function startFork(forkUrl: string): Promise<{ rpc: string; proc: ChildProcess }> {
  const port = await freePort();
  // One block a second, as on Sepolia: the relayer sends a result only once the latest block has reached its completedAt.
  const proc = spawn('anvil', ['--fork-url', forkUrl, '--chain-id', String(SEPOLIA), '--port', String(port), '--silent', '--block-time', '1'], { stdio: 'ignore' });
  const rpc = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      if (Number(await rpcCall(rpc, 'eth_chainId', [])) === SEPOLIA) break;
    } catch {
      if (i > 300) throw new Error('the fork did not start');
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { rpc, proc };
}

/** Sends 10 ETH on the fork from Anvil's first unlocked account to `to`, and waits for it. */
async function fundOnFork(rpc: string, to: Address) {
  const [from] = (await rpcCall(rpc, 'eth_accounts', [])) as Address[];
  const hash = (await rpcCall(rpc, 'eth_sendTransaction', [{ from, to, value: `0x${(10n ** 19n).toString(16)}` }])) as Hex;
  const receipt = await createPublicClient({ transport: http(rpc) }).waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('funding a throwaway account on the fork reverted');
}

const required = (name: string) => process.env[name]!;

let fork: { rpc: string; proc: ChildProcess } | undefined;
try {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // 1. Chain, deployer and relayer.
  let rpcs: string[];
  let deployerKey: Hex;
  let relayerKey: Hex;
  if (mode === 'fork') {
    fork = await startFork(required('FORK_RPC_URL'));
    rpcs = [fork.rpc];
    deployerKey = generatePrivateKey();
    relayerKey = generatePrivateKey();
    secrets.push(deployerKey, relayerKey);
    await fundOnFork(fork.rpc, privateKeyToAddress(deployerKey));
    await fundOnFork(fork.rpc, privateKeyToAddress(relayerKey));
    const block = BigInt((await rpcCall(fork.rpc, 'eth_blockNumber', [])) as string);
    note('fork', true, `anvil --fork-url <FORK_RPC_URL> --chain-id ${SEPOLIA}, forked at Sepolia block ${block}; throwaway deployer and relayer funded with 10 ETH each from the first Anvil account`);
  } else {
    rpcs = required('SEPOLIA_RPC_URL').split(',').map((u) => u.trim()).filter(Boolean);
    deployerKey = required('DEPLOYER_PRIVATE_KEY') as Hex;
    relayerKey = required('RELAYER_PRIVATE_KEY') as Hex;
  }
  const rpc = rpcs[0]!;
  const pub = createPublicClient({ transport: http(rpc) });
  const chainId = await pub.getChainId();
  note('chain', chainId === SEPOLIA, `eth_chainId ${chainId}`);
  if (chainId !== SEPOLIA) throw new Error('not on Sepolia');

  // 2. Deploy with DeploySepolia for the committed role and payout addresses.
  const a = parseStrictJson(readFileSync(join(repoRoot, 'docker', 'addresses.json'), 'utf8')) as {
    bankAuthority: Address; releaseAuthority: Address; buyerAgent: Address;
    providers: Record<'alpha' | 'beta', { signer: Address; payout: Address }>;
  };
  const deployEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DEPLOYER_PRIVATE_KEY: deployerKey,
    BANK_AUTHORITY: a.bankAuthority,
    RELEASE_AUTHORITY: a.releaseAuthority,
    BUYER_AGENT: a.buyerAgent,
    PROVIDER_ALPHA_SIGNER: a.providers.alpha.signer,
    PROVIDER_ALPHA_PAYOUT: a.providers.alpha.payout,
    PROVIDER_BETA_SIGNER: a.providers.beta.signer,
    PROVIDER_BETA_PAYOUT: a.providers.beta.payout,
  };
  const manifestOut = join(contractsDir, 'deployment-manifest.sepolia.json');
  rmSync(manifestOut, { force: true });
  const deploy = run('forge', ['script', 'script/DeploySepolia.s.sol:DeploySepolia', '--rpc-url', rpc, '--broadcast', '--slow', '--skip-simulation'], { cwd: contractsDir, env: deployEnv });
  const deployed = deploy.status === 0 && existsSync(manifestOut);
  note('deploy', deployed, deployed ? 'forge script script/DeploySepolia.s.sol:DeploySepolia --rpc-url <rpc> --broadcast --slow --skip-simulation' : `forge script exited ${deploy.status}${deploy.status === 0 ? ' without writing the manifest' : ''}`);
  if (!deployed) throw new Error('deployment failed');
  const manifestName = mode === 'fork' ? 'deployment-manifest.sepolia-fork.json' : 'deployment-manifest.sepolia.json';
  const manifestPath = join(outDir, manifestName);
  copyFileSync(manifestOut, manifestPath);
  if (mode === 'live') copyFileSync(manifestOut, join(repoRoot, 'deployment-manifest.sepolia.json'));
  rmSync(manifestOut, { force: true });
  const manifest = parseStrictJson(readFileSync(manifestPath, 'utf8')) as { settlementVault: Address; mockUSDC: Address; chainId: number };

  // 3. Funding: the vault's balance, and the mint transaction from the broadcast record.
  const balance = await pub.readContract({ address: manifest.mockUSDC, abi: erc20Abi, functionName: 'balanceOf', args: [manifest.settlementVault] });
  note('vault balance', balance === MINTED, `usdc.balanceOf(vault) = ${balance}`);
  const broadcast = parseStrictJson(readFileSync(join(contractsDir, 'broadcast', 'DeploySepolia.s.sol', String(SEPOLIA), 'run-latest.json'), 'utf8')) as {
    transactions: { hash: Hex; function: string | null; contractAddress: Address | null; transactionType: string }[];
  };
  const mint = broadcast.transactions.find((t) => t.function?.startsWith('mint(') && t.contractAddress?.toLowerCase() === manifest.mockUSDC.toLowerCase());
  const mintReceipt = mint && (await pub.getTransactionReceipt({ hash: mint.hash }));
  note('mint transaction', mintReceipt?.status === 'success', mint ? `${mint.hash} in block ${mintReceipt?.blockNumber}` : 'not found in the broadcast record');
  writeAtomic(join(outDir, 'mint-transaction.json'), `${JSON.stringify({
    network: mode === 'fork' ? 'sepolia-fork' : 'sepolia', chainId, mockUSDC: manifest.mockUSDC, settlementVault: manifest.settlementVault,
    mintTxHash: mint?.hash ?? null, blockNumber: mintReceipt?.blockNumber.toString() ?? null, vaultBalance: balance.toString(),
  }, null, 2)}\n`);
  if (balance !== MINTED || !mint) throw new Error('funding check failed');

  // 4. The services sign for the new vault.
  writeAtomic(join(repoRoot, 'docker', 'chain.env'),
    `# Generated by scripts/sepolia-rehearse.ts; matches ${manifestName}\nRECORD_CHAIN_ID=${chainId}\nRECORD_VERIFYING_CONTRACT=${manifest.settlementVault}\n`);
  const composeEnv: NodeJS.ProcessEnv = { ...process.env, COMPOSE_PROJECT_NAME: project, EUTHYNA_IMAGE: image };
  delete composeEnv.COMPOSE_FILE;
  for (const args of [['down', '-v'], ['build', '-q'], ['up', '-d', '--wait']]) {
    const r = run('docker', ['compose', ...args], { env: composeEnv });
    if (r.status !== 0) throw new Error(`docker compose ${args.join(' ')} exited ${r.status}`);
  }
  note('services', true, `docker compose up -d --wait under ${project} with ${image}`);

  // 5. Orders #1 and #4, then verifyctl and the calldata decode for each.
  const runnerEnv: NodeJS.ProcessEnv = { ...composeEnv, RELAYER_PRIVATE_KEY: relayerKey };
  const expect = { order1: { winner: 'beta', fee: '4000000' }, order4: { winner: 'alpha', fee: '3000000' } } as const;
  for (const name of ['order1', 'order4'] as const) {
    const r = run(process.execPath, ['scripts/run-order.ts', name, ...rpcs.flatMap((u) => ['--rpc', u]), '--manifest', manifestPath,
      '--contracts-out', join(contractsDir, 'out'), '--out', outDir], { cwd: servicesDir, env: runnerEnv });
    const { settled, result: s } = orderSettled(r, expect[name]);
    note(`${name} settles`, settled, `run-order exit ${r.status}${s ? `, winner ${s.winner}, fee ${s.fee}, every runner check ${s.ok ? 'passed' : 'not passed'}, tx ${s.txHash}` : ', no result line'}`);
    if (!settled || s?.saved === undefined || s.txHash === undefined) continue;

    const v = run(process.execPath, [verifyctl, 'verify', '--manifest', manifestPath, '--bundle', join(s.saved, 'AuditBundle.json'), ...rpcs.flatMap((u) => ['--rpc', u]), '--tx', s.txHash]);
    writeAtomic(join(s.saved, 'verifyctl.json'), redact(v.stdout, secrets));
    const { passed, stages } = verifyPassed(v);
    note(`${name} verifyctl`, passed, `exit ${v.status}, Stages 1 to 3: ${stages}`);

    const d = run(process.execPath, [verifyctl, 'decode', '--tx', s.txHash, '--rpc', rpc]);
    writeAtomic(join(s.saved, 'calldata-decoded.json'), redact(d.stdout, secrets));
    note(`${name} calldata decode`, d.status === 0 && d.stdout.length > 0, `verifyctl decode --tx ${s.txHash}: exit ${d.status}, ${d.stdout.length > 0 ? 'output saved' : 'no output'}`);
  }
} catch (err) {
  note('run', false, (err as Error).message.split('\n').map((l) => l.trim()).filter(Boolean).join(' | '));
} finally {
  fork?.proc.kill();
  writeAtomic(join(outDir, 'summary.json'), `${JSON.stringify({ mode, steps }, null, 2)}\n`);
}
const failed = steps.filter((s) => !s.ok);
console.log(`sepolia ${mode}: ${steps.length - failed.length} of ${steps.length} steps pass`);
process.exit(failed.length === 0 ? 0 : 1);
