// deployLocal on a local Anvil chain checks each deployment's runtime code against its artifact:
// a vault whose creation code leaves no runtime code, or whose runtime code differs from the
// artifact's deployed bytecode outside the immutable ranges, stops the deployment before the vault
// is funded, and nothing is returned to publish. The real artifacts deploy and pass.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createPublicClient, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { DeployedCodeMismatch, deployLocal, InvalidArtifact, localDevAccount, predictLocalDeployment, ZeroAuthority } from '../src/chain/contracts.ts';

const OUT = resolve(import.meta.dirname, '../../../contracts/out');
let anvil: ChildProcess;
let rpcUrl: string;

before(async () => {
  const port = await new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
  rpcUrl = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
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
});
after(() => anvil?.kill());

const roles = () => ({ bankAuthority: privateKeyToAddress(generatePrivateKey()), releaseAuthority: privateKeyToAddress(generatePrivateKey()), buyerAgent: privateKeyToAddress(generatePrivateKey()) });
const nonce = () => createPublicClient({ transport: http(rpcUrl) }).getTransactionCount({ address: localDevAccount(31337).address });

/** A copy of contracts/out whose SettlementVault artifact is changed by `edit`. */
function outWith(edit: (artifact: { bytecode: { object: string }; deployedBytecode: { object: string } }) => void, name: 'SettlementVault' | 'MockUSDC' = 'SettlementVault'): string {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-out-'));
  cpSync(OUT, dir, { recursive: true });
  const path = join(dir, `${name}.sol`, `${name}.json`);
  const artifact = JSON.parse(readFileSync(path, 'utf8'));
  edit(artifact);
  writeFileSync(path, JSON.stringify(artifact));
  return dir;
}

test('the real artifacts deploy: each runtime code matches its artifact with the immutables masked, and deployLocal returns the manifest', async () => {
  const m = await deployLocal(rpcUrl, OUT, roles());
  assert.equal(m.chainId, 31337);
});

for (const [what, edit, said] of [
  ['creation code that leaves no runtime code', (a: { bytecode: { object: string } }) => { a.bytecode.object = '0x600080f3'; }, /SettlementVault: no runtime code at the deployed address/],
  ['runtime code that differs from the artifact outside the immutable ranges', (a: { deployedBytecode: { object: string } }) => {
    const o = a.deployedBytecode.object;
    a.deployedBytecode.object = `${o.slice(0, 4)}${o.slice(4, 6) === 'ff' ? '00' : 'ff'}${o.slice(6)}`;
  }, /SettlementVault: the runtime code is not the artifact's deployed bytecode/],
] as const) {
  test(`a vault with ${what}: the deployment stops before the vault is funded, and nothing is returned`, async () => {
    const before = await nonce();
    await assert.rejects(deployLocal(rpcUrl, outWith(edit as never), roles()), (err: unknown) => err instanceof DeployedCodeMismatch && said.test(err.message));
    assert.equal(await nonce(), before + 2, 'a transaction after the two deployments was sent');
  });
}

// deploy-local reads the chain ID and the vault address the deployment will produce, and creates the
// deployment directory, before it sends any transaction: a bad --out-root sends nothing.
const deployScript = resolve(import.meta.dirname, '..', 'scripts', 'deploy-local.ts');
function deployRun(outRoot: string, contractsOut = OUT, editPins: (pins: Record<string, never>) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-run-'));
  const addresses = join(dir, 'addresses.json');
  const word = (c: string) => `0x${c.repeat(40)}`;
  const pins = { ...roles(), providers: { alpha: { signer: word('4'), payout: word('5') }, beta: { signer: word('6'), payout: word('7') } } };
  editPins(pins as never);
  writeFileSync(addresses, JSON.stringify(pins));
  return spawnSync(process.execPath, [deployScript, '--rpc', rpcUrl, '--contracts-out', contractsOut, '--addresses', addresses, '--out-root', outRoot], { encoding: 'utf8' });
}

test('deploy-local with an --out-root that is a regular file: exit 1 naming the step, and the deployer nonce is unchanged', async () => {
  const outRoot = join(mkdtempSync(join(tmpdir(), 'deploy-root-')), 'not-a-directory');
  writeFileSync(outRoot, 'kept\n');
  const before = await nonce();
  const r = deployRun(outRoot);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^deploy-local: creating the deployment directory under --out-root failed \([A-Za-z]+\)\n$/);
  assert.equal(await nonce(), before, 'a transaction was sent');
  assert.equal(readFileSync(outRoot, 'utf8'), 'kept\n');
});

test('deploy-local whose deployment directory already exists: exit 1, the directory is left as it was, and the deployer nonce is unchanged', async () => {
  const outRoot = mkdtempSync(join(tmpdir(), 'deploy-root-'));
  const predicted = await predictLocalDeployment(rpcUrl);
  const taken = join(outRoot, `${predicted.chainId}-${predicted.settlementVault.toLowerCase()}`);
  mkdirSync(taken);
  writeFileSync(join(taken, 'manifest.json'), 'old\n');
  const before = await nonce();
  const r = deployRun(outRoot);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stderr, 'deploy-local: creating the deployment directory under --out-root failed (Error)\n');
  assert.equal(await nonce(), before, 'a transaction was sent');
  assert.deepEqual(readdirSync(taken), ['manifest.json']);
  assert.equal(readFileSync(join(taken, 'manifest.json'), 'utf8'), 'old\n');
});

test('deploy-local into a fresh --out-root: the directory it prints is the one named before the deployment, holding the manifest and chain.env', async () => {
  const outRoot = mkdtempSync(join(tmpdir(), 'deploy-root-'));
  const predicted = await predictLocalDeployment(rpcUrl);
  const before = await nonce();
  const r = deployRun(outRoot);
  assert.equal(r.status, 0, r.stderr);
  const dir = join(outRoot, `${predicted.chainId}-${predicted.settlementVault.toLowerCase()}`);
  assert.equal(r.stdout, `${dir}\n`);
  assert.deepEqual(readdirSync(dir).sort(), ['chain.env', 'manifest.json']);
  assert.deepEqual(readdirSync(outRoot), [`${predicted.chainId}-${predicted.settlementVault.toLowerCase()}`], 'a staging directory was left');
  assert.equal(await nonce(), before + 3);
});

// Every artifact fault known locally is refused before any transaction.
const ARTIFACT_FAULTS = [
  ['an empty deployed bytecode', 'SettlementVault', (a: { deployedBytecode: { object: string } }) => { a.deployedBytecode.object = '0x'; }],
  ['no deployed bytecode', 'SettlementVault', (a: { deployedBytecode?: unknown }) => { delete a.deployedBytecode; }],
  ['a deployed bytecode of odd length', 'MockUSDC', (a: { deployedBytecode: { object: string } }) => { a.deployedBytecode.object += 'a'; }],
  ['an empty creation bytecode', 'MockUSDC', (a: { bytecode: { object: string } }) => { a.bytecode.object = '0x'; }],
  ['an immutable range past the end of the deployed bytecode', 'SettlementVault', (a: { deployedBytecode: { object: string; immutableReferences?: object } }) => { a.deployedBytecode.immutableReferences = { '1': [{ start: (a.deployedBytecode.object.length - 2) / 2, length: 32 }] }; }],
] as const;
for (const [what, name, edit] of ARTIFACT_FAULTS) {
  test(`deploy-local with ${what} in the ${name} artifact: exit 1 naming the step, nothing left under --out-root, and the deployer nonce is unchanged`, async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'deploy-root-'));
    const before = await nonce();
    const r = deployRun(outRoot, outWith(edit as never, name));
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'deploy-local: reading the contract artifacts in --contracts-out failed (InvalidArtifact)\n');
    assert.deepEqual(readdirSync(outRoot), []);
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
  test(`deployLocal with ${what} in the ${name} artifact: InvalidArtifact, and the deployer nonce is unchanged`, async () => {
    const before = await nonce();
    await assert.rejects(deployLocal(rpcUrl, outWith(edit as never, name), roles()), (err: unknown) => err instanceof InvalidArtifact && err.message.startsWith(`${name}: `));
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
}

// Every ABI entry the deployment and the funding use is resolved before any transaction: each one
// removed from its artifact is refused with the deployer nonce unchanged, through deployLocal and
// through deploy-local. A decimals entry with no output is refused the same way, since its read is
// decoded after the sends.
type AbiEntry = { type: string; name?: string; inputs?: { type: string }[]; outputs?: unknown[] };
const without = (type: string, name?: string) => (a: { abi: AbiEntry[] }) => {
  const n = a.abi.length;
  a.abi = a.abi.filter((e) => !(e.type === type && e.name === name));
  assert.ok(a.abi.length < n, `the artifact has no ${type} ${name ?? ''}`);
};
// The same name with other input types is another selector: the entry is retyped in place.
const retyped = (type: string, name: string | undefined, types: string[]) => (a: { abi: AbiEntry[] }) => {
  const e = a.abi.find((x) => x.type === type && x.name === name);
  assert.ok(e !== undefined && e.inputs !== undefined && e.inputs.length === types.length, `the artifact has no ${type} ${name ?? ''} of ${types.length} inputs`);
  e.inputs.forEach((input, n) => (input.type = types[n]!));
};
const ABI_FAULTS = [
  ['no mint function', 'MockUSDC', 'mint(address,uint256)', without('function', 'mint')],
  ['mint(address,uint128) in place of mint(address,uint256)', 'MockUSDC', 'mint(address,uint256)', retyped('function', 'mint', ['address', 'uint128'])],
  ['no balanceOf function', 'MockUSDC', 'balanceOf(address)', without('function', 'balanceOf')],
  ['balanceOf(bytes20) in place of balanceOf(address)', 'MockUSDC', 'balanceOf(address)', retyped('function', 'balanceOf', ['bytes20'])],
  ['no decimals function', 'MockUSDC', 'decimals()', without('function', 'decimals')],
  ['a decimals function with no output', 'MockUSDC', 'decimals()', (a: { abi: AbiEntry[] }) => {
    const d = a.abi.find((e) => e.type === 'function' && e.name === 'decimals');
    assert.ok(d !== undefined);
    d.outputs = [];
  }],
  ['no constructor', 'SettlementVault', 'its constructor', without('constructor')],
  ['a constructor taking (address,address,bytes20)', 'SettlementVault', 'its constructor', retyped('constructor', undefined, ['address', 'address', 'bytes20'])],
] as const;
for (const [what, name, entry, edit] of ABI_FAULTS) {
  test(`deployLocal with ${what} in the ${name} ABI: InvalidArtifact naming the entry, and the deployer nonce is unchanged`, async () => {
    const before = await nonce();
    await assert.rejects(deployLocal(rpcUrl, outWith(edit as never, name), roles()), (err: unknown) => err instanceof InvalidArtifact && err.message === `${name}: the ABI cannot encode ${entry}`);
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
  test(`deploy-local with ${what} in the ${name} ABI: exit 1 naming the artifact step, nothing under --out-root, and the deployer nonce is unchanged`, async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'deploy-root-'));
    const before = await nonce();
    const r = deployRun(outRoot, outWith(edit as never, name));
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stderr, 'deploy-local: reading the contract artifacts in --contracts-out failed (InvalidArtifact)\n');
    assert.deepEqual(readdirSync(outRoot), []);
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
}

// Every authority is refused as the zero address before anything is sent: the three deployment
// roles through deployLocal, and those three and each provider's signer and payout through
// deploy-local (the pinned addresses file).
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
for (const role of ['bankAuthority', 'releaseAuthority', 'buyerAgent'] as const) {
  test(`deployLocal with ${role} the zero address: ZeroAuthority, and the deployer nonce is unchanged`, async () => {
    const before = await nonce();
    await assert.rejects(deployLocal(rpcUrl, OUT, { ...roles(), [role]: ZERO_ADDRESS }), (err: unknown) => err instanceof ZeroAuthority && err.message === `deployLocal: ${role} is the zero address`);
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
}
const ZERO_PINS: [string, (p: Record<string, any>) => void][] = [
  ['bankAuthority', (p) => (p.bankAuthority = ZERO_ADDRESS)],
  ['releaseAuthority', (p) => (p.releaseAuthority = ZERO_ADDRESS)],
  ['buyerAgent', (p) => (p.buyerAgent = ZERO_ADDRESS)],
  ['alpha signer', (p) => (p.providers.alpha.signer = ZERO_ADDRESS)],
  ['alpha payout', (p) => (p.providers.alpha.payout = ZERO_ADDRESS)],
  ['beta signer', (p) => (p.providers.beta.signer = ZERO_ADDRESS)],
  ['beta payout', (p) => (p.providers.beta.payout = ZERO_ADDRESS)],
];
for (const [what, edit] of ZERO_PINS) {
  test(`deploy-local with the ${what} pinned as the zero address: exit 1 naming the addresses step, nothing under --out-root, and the deployer nonce is unchanged`, async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'deploy-root-'));
    const before = await nonce();
    const r = deployRun(outRoot, OUT, edit as never);
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'deploy-local: reading --addresses failed (Error)\n');
    assert.deepEqual(readdirSync(outRoot), []);
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
}
