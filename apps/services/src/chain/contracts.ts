import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import type { ChainManifest } from './manifest.ts';

// Contract ABIs and bytecode come from the Foundry build output of contracts/ (an input path),
// so the runner never carries its own copy of the contract interface.

export interface Artifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
}

export function loadArtifact(outDir: string, name: 'SettlementVault' | 'MockUSDC'): Artifact {
  const raw = JSON.parse(readFileSync(join(outDir, `${name}.sol`, `${name}.json`), 'utf8')) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: raw.abi, bytecode: raw.bytecode.object };
}

/** The well-known first development account of a local Anvil node. Refused on any other chain. */
export function localDevAccount(chainId: number) {
  if (chainId !== 31337) throw new Error(`the local development account is for chain 31337 only, not ${chainId}`);
  return mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 0 });
}

export interface LocalDeployRoles {
  readonly bankAuthority: Address;
  readonly releaseAuthority: Address;
  readonly buyerAgent: Address;
}

/**
 * Deploys MockUSDC and SettlementVault on a local Anvil chain, mints 1,000 mUSDC (1_000_000_000 base
 * units) to the vault, checks the balance, and returns the manifest. Refuses any chain but 31337.
 */
export async function deployLocal(rpcUrl: string, outDir: string, roles: LocalDeployRoles): Promise<ChainManifest> {
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  const account = localDevAccount(chainId);
  const chain = { id: chainId, name: 'local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const usdc = loadArtifact(outDir, 'MockUSDC');
  const vault = loadArtifact(outDir, 'SettlementVault');

  const deployed = async (hash: Hex): Promise<Address> => {
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.contractAddress === null || receipt.contractAddress === undefined) throw new Error('deployment failed');
    return getAddress(receipt.contractAddress);
  };
  const usdcAddress = await deployed(await wallet.deployContract({ abi: usdc.abi, bytecode: usdc.bytecode }));
  const vaultAddress = await deployed(
    await wallet.deployContract({
      abi: vault.abi,
      bytecode: vault.bytecode,
      args: [roles.bankAuthority, roles.releaseAuthority, usdcAddress],
    }),
  );
  const mint = await wallet.writeContract({ address: usdcAddress, abi: usdc.abi, functionName: 'mint', args: [vaultAddress, 1_000_000_000n] });
  await pub.waitForTransactionReceipt({ hash: mint });
  const balance = (await pub.readContract({ address: usdcAddress, abi: usdc.abi, functionName: 'balanceOf', args: [vaultAddress] })) as bigint;
  if (balance !== 1_000_000_000n) throw new Error(`vault balance ${balance}, expected 1000000000`);
  const decimals = Number(await pub.readContract({ address: usdcAddress, abi: usdc.abi, functionName: 'decimals' }));

  return {
    chainId,
    settlementVault: vaultAddress,
    mockUSDC: usdcAddress,
    paymentTokenDecimals: decimals,
    bankAuthority: roles.bankAuthority,
    releaseAuthority: roles.releaseAuthority,
    buyerAgent: roles.buyerAgent,
  };
}

export function relayerAccount(chainId: number, env: NodeJS.ProcessEnv = process.env) {
  const key = env.RELAYER_PRIVATE_KEY;
  if (key !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('RELAYER_PRIVATE_KEY is malformed');
    return privateKeyToAccount(key as Hex);
  }
  return localDevAccount(chainId);
}
