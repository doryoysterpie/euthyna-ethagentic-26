import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  getAddress,
  getContractAddress,
  http,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import type { ChainManifest } from './manifest.ts';

// Contract ABIs and bytecode come from the Foundry build output of contracts/ (an input path),
// so the runner never carries its own copy of the contract interface. After each deployment the
// runtime code at the new address must equal the artifact's deployed bytecode, with the bytes of
// each immutable value masked in both; otherwise the deployment stops before anything is funded or
// published.

export interface Artifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
  readonly deployedBytecode: Hex;
  /** Byte ranges of immutable values in the deployed bytecode, filled in at construction. */
  readonly immutableRanges: readonly { start: number; length: number }[];
}

export class InvalidArtifact extends Error {}

const HEX_CODE = /^0x(?:[0-9a-fA-F]{2})+$/;

/**
 * Reads a Foundry artifact and refuses it, before anything is sent, unless its ABI is an array, its
 * creation bytecode and deployed bytecode are each non-empty hex with whole bytes, and every immutable
 * range lies inside the deployed bytecode. The message names the contract and the fault only.
 */
export function loadArtifact(outDir: string, name: 'SettlementVault' | 'MockUSDC'): Artifact {
  let raw: {
    abi?: unknown;
    bytecode?: { object?: unknown };
    deployedBytecode?: { object?: unknown; immutableReferences?: Record<string, { start: number; length: number }[]> };
  };
  try {
    raw = JSON.parse(readFileSync(join(outDir, `${name}.sol`, `${name}.json`), 'utf8'));
  } catch {
    throw new InvalidArtifact(`${name}: the artifact cannot be read as JSON`);
  }
  if (typeof raw !== 'object' || raw === null || !Array.isArray(raw.abi)) throw new InvalidArtifact(`${name}: the artifact holds no ABI`);
  const bytecode = raw.bytecode?.object;
  const deployed = raw.deployedBytecode?.object;
  if (typeof bytecode !== 'string' || !HEX_CODE.test(bytecode)) throw new InvalidArtifact(`${name}: the artifact holds no creation bytecode`);
  if (typeof deployed !== 'string' || !HEX_CODE.test(deployed)) throw new InvalidArtifact(`${name}: the artifact holds no deployed bytecode`);
  const immutableRanges = Object.values(raw.deployedBytecode?.immutableReferences ?? {}).flat();
  const size = (deployed.length - 2) / 2;
  if (immutableRanges.some((r) => !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.length) || r.start < 0 || r.length <= 0 || r.start + r.length > size)) {
    throw new InvalidArtifact(`${name}: an immutable range lies outside the deployed bytecode`);
  }
  return { abi: raw.abi as Abi, bytecode: bytecode as Hex, deployedBytecode: deployed as Hex, immutableRanges };
}

/** Runtime code as lower-case hex with each immutable range set to zero bytes. */
function masked(code: Hex, ranges: Artifact['immutableRanges']): string {
  const hex = code.slice(2).toLowerCase().split('');
  for (const { start, length } of ranges) hex.fill('0', 2 * start, Math.min(hex.length, 2 * (start + length)));
  return hex.join('');
}

export class DeployedCodeMismatch extends Error {}

/** Refuses unless the runtime code at `address` is non-empty and equals the artifact's deployed bytecode, immutables masked. */
export async function checkDeployedCode(
  pub: { getCode: (args: { address: Address }) => Promise<Hex | undefined> },
  address: Address,
  name: string,
  artifact: Artifact,
): Promise<void> {
  const code = await pub.getCode({ address });
  if (code === undefined || code === '0x') throw new DeployedCodeMismatch(`${name}: no runtime code at the deployed address`);
  if (artifact.deployedBytecode === '0x' || masked(code, artifact.immutableRanges) !== masked(artifact.deployedBytecode, artifact.immutableRanges)) {
    throw new DeployedCodeMismatch(`${name}: the runtime code is not the artifact's deployed bytecode`);
  }
}

/** The well-known first development account of a local Anvil node. Refused on any other chain. */
export function localDevAccount(chainId: number) {
  if (chainId !== 31337) throw new Error(`the local development account is for chain 31337 only, not ${chainId}`);
  return mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 0 });
}

/**
 * The chain ID and SettlementVault address deployLocal will produce, read before it sends anything:
 * MockUSDC is created at the development account's next nonce and the vault at the one after, so the
 * vault's address follows from that account and nonce. Reads only; refuses any chain but 31337.
 */
export async function predictLocalDeployment(rpcUrl: string): Promise<{ chainId: number; settlementVault: Address }> {
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  const from = localDevAccount(chainId).address;
  const nonce = await pub.getTransactionCount({ address: from, blockTag: 'pending' });
  return { chainId, settlementVault: getContractAddress({ from, nonce: BigInt(nonce) + 1n }) };
}

export interface LocalDeployRoles {
  readonly bankAuthority: Address;
  readonly releaseAuthority: Address;
  readonly buyerAgent: Address;
}

/**
 * Deploys MockUSDC and SettlementVault on a local Anvil chain, checks each one's runtime code against
 * its artifact (checkDeployedCode), mints 1,000 mUSDC (1_000_000_000 base units) to the vault, checks
 * the balance, and returns the manifest. Refuses any chain but 31337.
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
  await checkDeployedCode(pub, usdcAddress, 'MockUSDC', usdc);
  const vaultAddress = await deployed(
    await wallet.deployContract({
      abi: vault.abi,
      bytecode: vault.bytecode,
      args: [roles.bankAuthority, roles.releaseAuthority, usdcAddress],
    }),
  );
  await checkDeployedCode(pub, vaultAddress, 'SettlementVault', vault);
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

/** The relayer's private key: RELAYER_PRIVATE_KEY, or the local development account's key on chain 31337 only. */
export function relayerKey(chainId: number, env: NodeJS.ProcessEnv = process.env): Hex {
  const key = env.RELAYER_PRIVATE_KEY;
  if (key !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('RELAYER_PRIVATE_KEY is malformed');
    return key as Hex;
  }
  return localDevKey(chainId);
}

/** The private key of localDevAccount. Refused on any chain but 31337. */
export function localDevKey(chainId: number): Hex {
  const key = localDevAccount(chainId).getHdKey().privateKey;
  if (key === null) throw new Error('the local development account has no private key');
  return bytesToHex(key);
}
