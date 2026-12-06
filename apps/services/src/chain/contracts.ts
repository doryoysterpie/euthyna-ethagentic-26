import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  http,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { strictAddress } from '../config.ts';
import type { ChainManifest } from './manifest.ts';
import { PINNED, pinnedEntry } from './pinned-abi.ts';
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
/** A deployLocal input that is malformed: the message names the input, never its value. */
export class InvalidDeployInput extends Error {}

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

/**
 * Refuses unless the runtime code at `address` is non-empty and equals the artifact's deployed
 * bytecode, immutables masked. The address is read by the one strict reader before any code is asked for.
 */
export async function checkDeployedCode(
  pub: { getCode: (args: { address: Address }) => Promise<Hex | undefined> },
  address: Address,
  name: string,
  artifact: Artifact,
): Promise<void> {
  const at = strictAddress(address, `${name}: the deployed address is not an address`);
  const code = await pub.getCode({ address: at });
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

/** The URL as given, once it parses as an http or https URL; otherwise a fixed InvalidDeployInput. */
function checkRpcUrl(rpcUrl: unknown): string {
  let ok = false;
  try {
    ok = typeof rpcUrl === 'string' && ['http:', 'https:'].includes(new URL(rpcUrl).protocol);
  } catch {
    ok = false;
  }
  if (!ok) throw new InvalidDeployInput('deployLocal: the RPC URL is not an http or https URL');
  return rpcUrl as string;
}

/** deployLocal's inputs, each checked before anything is read or sent; the roles in checksum form. */
export function checkDeployInputs(rpcUrl: unknown, outDir: unknown, roles: unknown): { rpcUrl: string; outDir: string; roles: LocalDeployRoles } {
  const url = checkRpcUrl(rpcUrl);
  if (typeof outDir !== 'string' || outDir.length === 0) throw new InvalidDeployInput('deployLocal: the build folder is not a path');
  if (typeof roles !== 'object' || roles === null) throw new InvalidDeployInput('deployLocal: the roles are not an object');
  const role = (name: keyof LocalDeployRoles): Address => {
    const message = `deployLocal: ${name} is not a nonzero 20-byte address`;
    let a: Address;
    try {
      a = strictAddress((roles as Record<string, unknown>)[name], message);
    } catch {
      throw new InvalidDeployInput(message);
    }
    if (a === ZERO) throw new InvalidDeployInput(message);
    return a;
  };
  return { rpcUrl: url, outDir, roles: { bankAuthority: role('bankAuthority'), releaseAuthority: role('releaseAuthority'), buyerAgent: role('buyerAgent') } };
}

/** Both artifacts deployLocal sends, each checked by loadArtifact and by deploymentFunctions. */
export interface DeployArtifacts {
  readonly usdc: Artifact;
  readonly vault: Artifact;
}

const MINT = 1_000_000_000n;
const ZERO: Address = '0x0000000000000000000000000000000000000000';

/**
 * Every ABI entry the deployment uses, each equal in full to its pinned form (pinnedEntry): both
 * constructors, mint(address,uint256), balanceOf(address) returning uint256 and decimals() returning
 * uint8, with their names and state mutability. Each is returned as the pinned one-entry ABI that
 * every later encode and decode uses.
 */
function deploymentFunctions(a: DeployArtifacts) {
  pinnedEntry(a.usdc.abi, 'MockUSDC', 'constructor');
  pinnedEntry(a.vault.abi, 'SettlementVault', 'constructor');
  return {
    mint: [pinnedEntry(a.usdc.abi, 'MockUSDC', 'mint')] as const,
    balanceOf: [pinnedEntry(a.usdc.abi, 'MockUSDC', 'balanceOf')] as const,
    decimals: [pinnedEntry(a.usdc.abi, 'MockUSDC', 'decimals')] as const,
  };
}

/**
 * Every transaction and read deployLocal makes, encoded from the artifacts: the two creation
 * payloads (the vault's with its constructor arguments), the mint call, and the balanceOf and
 * decimals reads. Each entry must equal its pinned form in full (deploymentFunctions), so an artifact
 * missing one, or holding one with other types, names or state mutability, is refused here, before
 * anything is sent. The message names the contract and the entry only.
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
    usdcDeploy: at('MockUSDC', 'its constructor', () => encodeDeployData({ abi: [PINNED.MockUSDC.constructor], bytecode: a.usdc.bytecode })),
    vaultDeploy: at('SettlementVault', 'its constructor', () =>
      encodeDeployData({ abi: [PINNED.SettlementVault.constructor], bytecode: a.vault.bytecode, args: [roles.bankAuthority, roles.releaseAuthority, usdcAddress] }),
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
  // Every input is checked before the chain is read: the RPC URL, the build folder, and each role as
  // a nonzero 20-byte address (0x and 40 hex digits, single case or a valid EIP-55 checksum). The
  // vault would revert on a zero authority only after MockUSDC is deployed, and the manifest would
  // refuse a malformed role only after all three transactions were sent. Each message names the
  // input and never quotes it.
  const valid = checkDeployInputs(rpcUrl, outDir, roles);
  roles = valid.roles;
  // Both artifacts are loaded and compared with the pinned ABIs before the chain is read, so an ABI
  // difference makes no RPC request at all.
  const artifacts = loadDeployArtifacts(outDir);
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  const account = localDevAccount(chainId);
  const chain = { id: chainId, name: 'local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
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
    // The receipt's address is read by the one strict reader, then compared in checksummed form.
    let deployedAt: Address | undefined;
    try {
      deployedAt = strictAddress(receipt.contractAddress, 'the receipt names no deployed address');
    } catch {
      deployedAt = undefined;
    }
    if (deployedAt === undefined || deployedAt !== strictAddress(expected, 'the predicted address is not an address')) {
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
