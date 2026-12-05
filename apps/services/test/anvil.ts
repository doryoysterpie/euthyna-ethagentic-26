// A local Anvil chain for tests: started on a free port, with the vault deployed for a world's
// pinned roles. Needs `anvil` on PATH and the contracts built under contracts/out.

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { createPublicClient, createTestClient, erc20Abi, http, type Address } from 'viem';
import type { Clock } from '../src/clock.ts';
import type { Pinned } from '../src/config.ts';
import { deployLocal, loadArtifact } from '../src/chain/contracts.ts';
import { pinsOf, type Manifest } from '../src/chain/manifest.ts';

export const CONTRACTS_OUT = process.env.CONTRACTS_OUT ?? resolve(import.meta.dirname, '../../../contracts/out');
export const vaultAbi = loadArtifact(CONTRACTS_OUT, 'SettlementVault').abi;

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });
}

export interface Chain {
  readonly rpcUrl: string;
  manifest: Manifest | undefined;
  /** Pass as startWorld's deployVault: deploys for the world's roles and records the manifest. */
  deployVault(pinned: Pinned): Promise<Address>;
  /** Mines a block stamped just after the services' clock (or after the latest block, if later), so the latest block has caught up with it. Returns the stamp. */
  alignBlockTime(clock: Clock): Promise<bigint>;
  balanceOf(address: Address): Promise<bigint>;
  stop(): void;
}

export async function startAnvil(): Promise<Chain> {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const proc: ChildProcess = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const pub = createPublicClient({ transport: http(rpcUrl) });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch (err) {
      if (i > 50) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const chain: Chain = {
    rpcUrl,
    manifest: undefined,
    async deployVault(pinned) {
      chain.manifest = { ...(await deployLocal(rpcUrl, CONTRACTS_OUT, pinned)), providers: pinsOf(pinned) };
      return chain.manifest.settlementVault;
    },
    async alignBlockTime(clock) {
      const latest = (await pub.getBlock()).timestamp;
      const next = clock.nowSeconds() + 1n > latest ? clock.nowSeconds() + 1n : latest + 1n;
      const test = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
      await test.setNextBlockTimestamp({ timestamp: next });
      await test.mine({ blocks: 1 });
      return next;
    },
    async balanceOf(address) {
      if (chain.manifest === undefined) throw new Error('no vault deployed');
      return pub.readContract({ address: chain.manifest.mockUSDC, abi: erc20Abi, functionName: 'balanceOf', args: [address] });
    },
    stop() {
      proc.kill();
    },
  };
  return chain;
}
