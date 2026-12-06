import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  http,
  toFunctionSignature,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import type { ChainManifest } from './manifest.ts';
import { parseStrictJson } from './strict-json.ts';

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
/** A deployment role or pinned authority that is the zero address. */
export class ZeroAuthority extends Error {}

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
    raw = parseStrictJson(readFileSync(join(outDir, `${name}.sol`, `${name}.json`), 'utf8')) as typeof raw;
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

/** Both artifacts deployLocal sends, each checked by loadArtifact and by resolveDeployAbi. */
export interface DeployArtifacts {
  readonly usdc: Artifact;
  readonly vault: Artifact;
}

const MINT = 1_000_000_000n;
const ZERO: Address = '0x0000000000000000000000000000000000000000';

/**
 * The one function in `abi` whose full signature (name and input types, so its selector) is
 * `signature`, as a one-entry ABI to encode and decode with. A function of that name with other
 * input types, such as balanceOf(bytes20) for balanceOf(address), does not match. With `uintOutput`,
 * its outputs must be exactly one unsigned integer. Anything else is InvalidArtifact naming the
 * contract and the signature.
 */
export function abiFunction(abi: Abi, contract: string, signature: string, uintOutput = false): readonly [AbiFunction] {
  const matches = abi.filter((i): i is AbiFunction => {
    if (i.type !== 'function') return false;
    try {
      return toFunctionSignature(i) === signature;
    } catch {
      return false;
    }
  });
  const f = matches.length === 1 ? matches[0]! : undefined;
  if (f === undefined || (uintOutput && !(f.outputs.length === 1 && /^uint(?:[0-9]+)?$/.test(f.outputs[0]!.type)))) {
    throw new InvalidArtifact(`${contract}: the ABI cannot encode ${signature}`);
  }
  return [f];
}

/** The constructor's input types, in order, or InvalidArtifact when they are not exactly `types`. */
function checkConstructor(abi: Abi, contract: string, types: readonly string[]): void {
  const c = abi.filter((i) => i.type === 'constructor');
  const inputs = c.length === 0 ? [] : c.length === 1 && c[0]!.type === 'constructor' ? c[0]!.inputs.map((i) => i.type) : null;
  if (c.length === 0 && types.length > 0) throw new InvalidArtifact(`${contract}: the ABI cannot encode its constructor`);
  if (inputs === null || inputs.length !== types.length || inputs.some((t, n) => t !== types[n])) {
    throw new InvalidArtifact(`${contract}: the ABI cannot encode its constructor`);
  }
}

/** Every function the deployment calls, by full signature; balanceOf and decimals are decoded as one uint. */
function deploymentFunctions(a: DeployArtifacts) {
  checkConstructor(a.usdc.abi, 'MockUSDC', []);
  checkConstructor(a.vault.abi, 'SettlementVault', ['address', 'address', 'address']);
  return {
    mint: abiFunction(a.usdc.abi, 'MockUSDC', 'mint(address,uint256)'),
    balanceOf: abiFunction(a.usdc.abi, 'MockUSDC', 'balanceOf(address)', true),
    decimals: abiFunction(a.usdc.abi, 'MockUSDC', 'decimals()', true),
  };
}

/**
 * Every transaction and read deployLocal makes, encoded from the artifacts: the two creation
 * payloads (the vault's with its constructor arguments), the mint call, and the balanceOf and
 * decimals reads. Each function is resolved by its full signature and each constructor by its input
 * types (deploymentFunctions), so an artifact missing one, or holding one with other input types, is
 * refused here, before anything is sent. The message names the contract and the entry only.
 */
function encodeDeployment(a: DeployArtifacts, roles: LocalDeployRoles, usdcAddress: Address, vaultAddress: Address) {
  const at = <T>(name: string, entry: string, f: () => T): T => {
    try {
      return f();
    } catch {
      throw new InvalidArtifact(`${name}: the ABI cannot encode ${entry}`);
    }
  };
  const fns = deploymentFunctions(a);
  return {
    fns,
    usdcDeploy: at('MockUSDC', 'its constructor', () => encodeDeployData({ abi: a.usdc.abi, bytecode: a.usdc.bytecode })),
    vaultDeploy: at('SettlementVault', 'its constructor', () =>
      encodeDeployData({ abi: a.vault.abi, bytecode: a.vault.bytecode, args: [roles.bankAuthority, roles.releaseAuthority, usdcAddress] }),
    ),
    mint: encodeFunctionData({ abi: fns.mint, args: [vaultAddress, MINT] }),
    balanceOf: encodeFunctionData({ abi: fns.balanceOf, args: [vaultAddress] }),
    decimals: encodeFunctionData({ abi: fns.decimals }),
  };
}

/**
 * Loads both artifacts and checks that every ABI entry the deployment uses resolves (encodeDeployment
 * with placeholder addresses). deploy-local runs this before it reads the chain; deployLocal runs it
 * again before it sends anything.
 */
export function loadDeployArtifacts(outDir: string): DeployArtifacts {
  const a = { usdc: loadArtifact(outDir, 'MockUSDC'), vault: loadArtifact(outDir, 'SettlementVault') };
  encodeDeployment(a, { bankAuthority: ZERO, releaseAuthority: ZERO, buyerAgent: ZERO }, ZERO, ZERO);
  return a;
}

/**
 * Deploys MockUSDC and SettlementVault on a local Anvil chain, checks each one's runtime code against
 * its artifact (checkDeployedCode), mints 1,000 mUSDC (1_000_000_000 base units) to the vault, checks
 * the balance, and returns the manifest. Refuses any chain but 31337.
 *
 * Every transaction is built before the first is sent: the two contract addresses follow from the
 * development account and its pending nonce, and the creation payloads and the mint and read calls
 * are encoded against them (encodeDeployment). Only then are the three transactions sent, in order,
 * at those nonces; a receipt that names another contract address, or a failed transaction, stops the
 * deployment.
 */
export async function deployLocal(rpcUrl: string, outDir: string, roles: LocalDeployRoles): Promise<ChainManifest> {
  // The vault takes the bank and release authorities in its constructor and reverts on the zero
  // address, but only after MockUSDC is deployed; every role is refused here, before the chain is read.
  for (const role of ['bankAuthority', 'releaseAuthority', 'buyerAgent'] as const) {
    if (BigInt(roles[role]) === 0n) throw new ZeroAuthority(`deployLocal: ${role} is the zero address`);
  }
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  const account = localDevAccount(chainId);
  const chain = { id: chainId, name: 'local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const artifacts = loadDeployArtifacts(outDir);
  const nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
  const usdcAddress = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
  const vaultAddress = getContractAddress({ from: account.address, nonce: BigInt(nonce) + 1n });
  const tx = encodeDeployment(artifacts, roles, usdcAddress, vaultAddress);

  const mined = async (hash: Hex) => {
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error('a deployment transaction failed');
    return receipt;
  };
  const deployed = async (data: Hex, at: number, expected: Address): Promise<void> => {
    const receipt = await mined(await wallet.sendTransaction({ data, nonce: at }));
    if (receipt.contractAddress === null || receipt.contractAddress === undefined || getAddress(receipt.contractAddress) !== expected) {
      throw new Error('deployment failed');
    }
  };
  await deployed(tx.usdcDeploy, nonce, usdcAddress);
  await checkDeployedCode(pub, usdcAddress, 'MockUSDC', artifacts.usdc);
  await deployed(tx.vaultDeploy, nonce + 1, vaultAddress);
  await checkDeployedCode(pub, vaultAddress, 'SettlementVault', artifacts.vault);
  await mined(await wallet.sendTransaction({ to: usdcAddress, data: tx.mint, nonce: nonce + 2 }));
  const read = async (data: Hex, functionName: 'balanceOf' | 'decimals'): Promise<bigint> => {
    const { data: out } = await pub.call({ to: usdcAddress, data });
    if (out === undefined) throw new Error(`${functionName} returned nothing`);
    const value: unknown = decodeFunctionResult({ abi: tx.fns[functionName], data: out });
    if (typeof value !== 'bigint' && typeof value !== 'number') throw new Error(`${functionName} returned no integer`);
    return BigInt(value);
  };
  const balance = await read(tx.balanceOf, 'balanceOf');
  if (balance !== MINT) throw new Error(`vault balance ${balance}, expected 1000000000`);
  const decimals = Number(await read(tx.decimals, 'decimals'));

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
