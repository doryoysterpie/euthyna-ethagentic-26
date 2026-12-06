import { parseStrictJson } from '../src/chain/strict-json.ts';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPublicClient, encodeFunctionData, erc20Abi, getAddress, http, type Address, type Hex } from 'viem';

import { writeFileAtomic } from '../src/files.ts';

export class ReplayError extends Error {}

const deployments = [
  ['mockUSDC', '0x1b40c5d58179e182805e0ea07bf1761b445fe7ee2cc15422466d23175331e670'],
  ['settlementVault', '0xb7cb945e6d413c687aa2f81d95bffe506e69ab5916140554f9f4350646707d45'],
] as const;
const mintAbi = [{ type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [
  { name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' },
], outputs: [] }] as const;

export function verifiedStages(status: number | null, output: string): string[] {
  if (status !== 0) throw new ReplayError('verification command failed');
  const report = parseStrictJson(output) as Record<'stage1' | 'stage2' | 'stage3', { status: string }>;
  const stages = [report.stage1?.status, report.stage2?.status, report.stage3?.status];
  if (!stages.every(stage => stage === 'PASS')) throw new ReplayError('verification stage failed');
  return stages;
}

export async function replayFork(upstream: string, evidence: string, verifier: string, out: string) {
  const source = createPublicClient({ transport: http(upstream, { retryCount: 1, timeout: 15_000 }) });
  if (await source.getChainId() !== 11155111) throw new ReplayError('expected Sepolia');
  const manifestPath = join(evidence, 'manifest.json');
  const manifest = parseStrictJson(readFileSync(manifestPath, 'utf8')) as {
    chainId: number; mockUSDC: Address; settlementVault: Address;
  };
  if (manifest.chainId !== 11155111) throw new ReplayError('expected Sepolia manifest');
  const settlements = parseStrictJson(readFileSync(join(evidence, 'settlements.json'), 'utf8')) as Record<string, Hex>;
  const first = await source.getTransaction({ hash: deployments[0][1] });
  if (first.blockNumber === null) throw new ReplayError('missing deployment block');
  const portServer = createServer();
  portServer.listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const address = portServer.address();
  if (!address || typeof address === 'string') throw new ReplayError('missing local port');
  await new Promise<void>((resolve, reject) => portServer.close(err => err ? reject(err) : resolve()));
  const rpc = 'http://127.0.0.1:' + address.port;
  const proc = spawn('anvil', ['--host', '127.0.0.1', '--port', String(address.port), '--silent',
    '--accounts', '0', '--chain-id', '11155111', '--fork-url', upstream,
    '--fork-block-number', String(first.blockNumber - 1n)], { stdio: 'ignore' });
  const stopped = once(proc, 'close');
  void stopped.catch(() => {});
  const local = createPublicClient({ transport: http(rpc, { retryCount: 0, timeout: 30_000, fetchOptions: { redirect: 'error' } }) });
  async function localRpc(method: string, params: unknown[]) {
    const response = await fetch(rpc, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const reply = parseStrictJson(await response.text());
    if (!response.ok || !reply || typeof reply !== 'object' || 'error' in reply || !('result' in reply)) {
      throw new ReplayError('local call failed: ' + method);
    }
    return reply.result;
  }
  async function send(from: Address, to: Address | null, data: Hex) {
    await localRpc('anvil_impersonateAccount', [from]);
    await localRpc('anvil_setBalance', [from, '0x8ac7230489e80000']);
    const hash = await localRpc('eth_sendTransaction', [{ from, ...(to ? { to } : {}), data }]) as Hex;
    const receipt = await local.waitForTransactionReceipt({ hash, timeout: 30_000 });
    if (receipt.status !== 'success') throw new ReplayError('local transaction reverted');
    return receipt;
  }
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) throw new ReplayError('fork process exited');
      try { if (await local.getChainId() === 11155111) break; } catch {}
      if (Date.now() >= deadline) throw new ReplayError('fork startup timed out');
      await delay(100);
    }
    if (await local.getBlockNumber({ cacheTime: 0 }) !== first.blockNumber - 1n) throw new ReplayError('unexpected fork block');
    for (const [name, hash] of deployments) {
      const tx = await source.getTransaction({ hash });
      if (tx.to !== null || tx.value !== 0n) throw new ReplayError('unexpected creation transaction');
      const receipt = await send(tx.from, null, tx.input);
      if (!receipt.contractAddress || getAddress(receipt.contractAddress) !== getAddress(manifest[name])) {
        throw new ReplayError('deployment address differs from manifest');
      }
    }
    const mint = 1_000_000_000n;
    await send(first.from, manifest.mockUSDC, encodeFunctionData({ abi: mintAbi, functionName: 'mint', args: [manifest.settlementVault, mint] }));
    if (await local.readContract({ address: manifest.mockUSDC, abi: erc20Abi, functionName: 'balanceOf', args: [manifest.settlementVault] }) !== mint) {
      throw new ReplayError('vault funding differs');
    }
    const results = [];
    for (const order of ['order1.json', 'order4.json']) {
      const hash = settlements[order];
      if (!hash) throw new ReplayError('missing settlement');
      const tx = await source.getTransaction({ hash });
      if (tx.blockNumber === null || !tx.to || getAddress(tx.to) !== getAddress(manifest.settlementVault) || tx.value !== 0n) {
        throw new ReplayError('unexpected settlement transaction');
      }
      const block = await source.getBlock({ blockNumber: tx.blockNumber });
      await localRpc('evm_setNextBlockTimestamp', ['0x' + block.timestamp.toString(16)]);
      const receipt = await send(tx.from, tx.to, tx.input);
      const verify = spawnSync(process.execPath, [verifier, 'verify', '--manifest', manifestPath,
        '--bundle', join(evidence, order), '--rpc', rpc, '--tx', receipt.transactionHash], { encoding: 'utf8', timeout: 45_000 });
      const stages = verifiedStages(verify.status, verify.stdout);
      results.push({ order, transactionHash: receipt.transactionHash, stages });
      console.log(order + ': ' + stages.join(' '));
    }
    mkdirSync(out, { recursive: true });
    writeFileAtomic(join(out, 'summary.json'), JSON.stringify({ mode: 'fork', chainId: manifest.chainId, orders: results }, null, 2) + '\n');
    console.log('fork rehearsal: 2 deployments, 1 mint, 2 settlements verified');
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await stopped;
  }
}
