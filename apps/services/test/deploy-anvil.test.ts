// deployLocal on a local Anvil chain checks each deployment's runtime code against its artifact:
// a vault whose creation code leaves no runtime code, or whose runtime code differs from the
// artifact's deployed bytecode outside the immutable ranges, stops the deployment before the vault
// is funded, and nothing is returned to publish. The real artifacts deploy and pass.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createPublicClient, getAddress, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { checkDeployedCode, DeployedCodeMismatch, deployLocal, InvalidArtifact, localDevAccount, InvalidDeployInput, predictLocalDeployment } from '../src/chain/contracts.ts';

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

/**
 * An RPC endpoint that counts every request it receives and forwards it to the Anvil node. The count
 * is read only after the client has finished: with deployRunAsync the child runs while this process's
 * event loop is free, so every request the child sends is received and counted before it exits.
 */
async function countingRpc(rewrite: (method: string, answer: { result?: unknown }) => void = () => undefined): Promise<{ url: string; count: () => number; close: () => Promise<void> }> {
  let n = 0;
  const server = createHttpServer((req, res) => {
    n += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) })
        .then(async (r) => {
          const asked = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method: string };
          const answer = (await r.json()) as { result?: unknown };
          rewrite(asked.method, answer);
          res.writeHead(r.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(answer));
        })
        .catch(() => res.destroy());
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, count: () => n, close: () => new Promise((r) => server.close(() => r())) };
}

/** deployRun as an asynchronous child against `rpc`, so a recorder in this process keeps serving while it runs. */
async function deployRunAsync(rpc: string, outRoot: string, editPins: (pins: Record<string, never>) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-run-'));
  const addresses = join(dir, 'addresses.json');
  const word = (c: string) => `0x${c.repeat(40)}`;
  const pins = { ...roles(), providers: { alpha: { signer: word('4'), payout: word('5') }, beta: { signer: word('6'), payout: word('7') } } };
  editPins(pins as never);
  writeFileSync(addresses, JSON.stringify(pins));
  const child = spawn(process.execPath, [deployScript, '--rpc', rpc, '--contracts-out', OUT, '--addresses', addresses, '--out-root', outRoot], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
  child.stderr!.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  const status = await new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return { status, stdout, stderr };
}

test('the counting RPC endpoint counts what a child sends: deploy-local into an --out-root that is a regular file reads the chain first, and each read is counted', async () => {
  const outRoot = join(mkdtempSync(join(tmpdir(), 'deploy-root-')), 'not-a-directory');
  writeFileSync(outRoot, 'kept\n');
  const rpc = await countingRpc();
  try {
    const r = await deployRunAsync(rpc.url, outRoot);
    // The endpoint is closed, and every request it received recorded, before the record is read.
    await rpc.close();
    assert.equal(r.status, 1, r.stdout);
    assert.ok(rpc.count() >= 1, 'the chain reads before the directory step were not counted');
  } finally {
    await rpc.close();
  }
});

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
    // The RPC URL is a counting endpoint, closed before its count is read: no request of any kind.
    const rpc = await countingRpc();
    try {
      await assert.rejects(deployLocal(rpc.url, outWith(edit as never, name), roles()), (err: unknown) => err instanceof InvalidArtifact && err.message.startsWith(`${name}: `));
    } finally {
      await rpc.close();
    }
    assert.equal(rpc.count(), 0, 'an RPC request was sent');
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
// The same selector with another output type decodes differently: the output is retyped in place.
const outputType = (name: string, type: string) => (a: { abi: AbiEntry[] }) => {
  const f = a.abi.find((e) => e.type === 'function' && e.name === name) as { outputs: { type: string }[] } | undefined;
  assert.ok(f !== undefined && f.outputs.length === 1, `the artifact has no ${name} with one output`);
  f.outputs[0]!.type = type;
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
  ...(['uint7', 'uint257', 'uint0', 'uint16'] as const).map((t) => [`a decimals function returning ${t}`, 'MockUSDC', 'decimals()', outputType('decimals', t)] as const),
  ['a balanceOf function returning uint128', 'MockUSDC', 'balanceOf(address)', outputType('balanceOf', 'uint128')],
  ['a balanceOf function returning int256', 'MockUSDC', 'balanceOf(address)', outputType('balanceOf', 'int256')],
  ['a decimals function that is view, not pure', 'MockUSDC', 'decimals()', (a: { abi: AbiEntry[] }) => {
    const d = a.abi.find((e) => e.type === 'function' && e.name === 'decimals') as AbiEntry & { stateMutability: string };
    assert.equal(d.stateMutability, 'pure');
    d.stateMutability = 'view';
  }],
  ['a mint function whose amount input is renamed', 'MockUSDC', 'mint(address,uint256)', (a: { abi: AbiEntry[] }) => {
    const m = a.abi.find((e) => e.type === 'function' && e.name === 'mint') as unknown as { inputs: { name: string }[] };
    assert.equal(m.inputs[1]!.name, 'amount');
    m.inputs[1]!.name = 'value';
  }],
  ['a constructor whose token input is renamed', 'SettlementVault', 'its constructor', (a: { abi: AbiEntry[] }) => {
    const c = a.abi.find((e) => e.type === 'constructor') as unknown as { inputs: { name: string }[] };
    assert.equal(c.inputs[2]!.name, 'token');
    c.inputs[2]!.name = 'asset';
  }],
  ['no constructor', 'SettlementVault', 'its constructor', without('constructor')],
  ["an error sharing the settledOrders(bytes32) getter's name", 'SettlementVault', 'settledOrders(bytes32)', (c: { abi: unknown[] }) => {
    c.abi.push({ type: 'error', name: 'settledOrders', inputs: [{ name: 'orderId', type: 'bytes32' }] });
  }],
  ['a null entry', 'MockUSDC', 'a null entry', (c: { abi: unknown[] }) => {
    c.abi.push(null);
  }],
  ['a constructor taking (address,address,bytes20)', 'SettlementVault', 'its constructor', retyped('constructor', undefined, ['address', 'address', 'bytes20'])],
] as const;
for (const [what, name, entry, edit] of ABI_FAULTS) {
  test(`deployLocal with ${what} in the ${name} ABI: InvalidArtifact with the fixed message, no RPC request, and the deployer nonce is unchanged`, async () => {
    const before = await nonce();
    // The artifacts are compared with the pinned ABIs before the chain is read: a counting endpoint,
    // closed before its count is read, receives nothing.
    const rpc = await countingRpc();
    try {
      await assert.rejects(deployLocal(rpc.url, outWith(edit as never, name), roles()), (err: unknown) => err instanceof InvalidArtifact && err.message === `${name}: the artifact ABI differs from the pinned ABI`);
    } finally {
      await rpc.close();
    }
    assert.equal(rpc.count(), 0, 'an RPC request was sent');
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

// Every role and pin is refused before anything is sent unless it is a nonzero 20-byte address:
// 0x and 40 hex digits, single case or a valid EIP-55 checksum. Each malformed form is tried for the
// three deployment roles through deployLocal and for those three and each provider's signer and
// payout through deploy-local (the pinned addresses file). The message is fixed and never quotes the
// value: the non-hex form carries a marker that must not appear in it. Each run goes to a counting
// RPC endpoint, which must receive nothing, and the deployer nonce must be unchanged.
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MARKER = 'ROLE-TEXT-MARKER-5c1e';
const VALID = getAddress('0x52908400098527886e0f7030069857d2e4169ee7');
const badChecksum = () => {
  const n = [...VALID].findIndex((c, i) => i > 1 && /[a-fA-F]/.test(c));
  const c = VALID[n]!;
  return `${VALID.slice(0, n)}${c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()}${VALID.slice(n + 1)}`;
};
const MALFORMED: [string, () => string][] = [
  ["'0x1'", () => '0x1'],
  ['short hex (39 digits)', () => VALID.slice(0, 41)],
  ['long hex (41 digits)', () => `${VALID}0`],
  ['a bad checksum', badChecksum],
  ['a non-hex marker', () => MARKER],
  ['zero', () => ZERO_ADDRESS],
];
test('the bad-checksum fixture differs from a valid address only in the case of one letter', () => {
  const b = badChecksum();
  assert.notEqual(b, VALID);
  assert.equal(b.toLowerCase(), VALID.toLowerCase());
});
for (const role of ['bankAuthority', 'releaseAuthority', 'buyerAgent'] as const) {
  for (const [form, value] of MALFORMED) {
    test(`deployLocal with ${role} as ${form}: InvalidDeployInput with a fixed message, no RPC request, and the deployer nonce is unchanged`, async () => {
      const before = await nonce();
      const rpc = await countingRpc();
      try {
        await assert.rejects(
          deployLocal(rpc.url, OUT, { ...roles(), [role]: value() } as never),
          (err: unknown) => err instanceof InvalidDeployInput && err.message === `deployLocal: ${role} is not a nonzero 20-byte address` && !err.message.includes(MARKER),
        );
      } finally {
        await rpc.close();
      }
      assert.equal(rpc.count(), 0, 'an RPC request was sent');
      assert.equal(await nonce(), before, 'a transaction was sent');
    });
  }
}
for (const [what, value] of [['an RPC URL that is not http or https', 'ftp://127.0.0.1:1'], ['an RPC URL that does not parse', MARKER]] as const) {
  test(`deployLocal with ${what}: InvalidDeployInput with a fixed message, and the deployer nonce is unchanged`, async () => {
    const before = await nonce();
    await assert.rejects(deployLocal(value, OUT, roles()), (err: unknown) => err instanceof InvalidDeployInput && err.message === 'deployLocal: the RPC URL is not an http or https URL');
    assert.equal(await nonce(), before, 'a transaction was sent');
  });
}
const PIN_SLOTS: [string, (p: Record<string, any>, v: string) => void][] = [
  ['bankAuthority', (p, v) => (p.bankAuthority = v)],
  ['releaseAuthority', (p, v) => (p.releaseAuthority = v)],
  ['buyerAgent', (p, v) => (p.buyerAgent = v)],
  ['alpha signer', (p, v) => (p.providers.alpha.signer = v)],
  ['alpha payout', (p, v) => (p.providers.alpha.payout = v)],
  ['beta signer', (p, v) => (p.providers.beta.signer = v)],
  ['beta payout', (p, v) => (p.providers.beta.payout = v)],
];
for (const [what, edit] of PIN_SLOTS) {
  for (const [form, value] of MALFORMED) {
    test(`deploy-local with the ${what} pinned as ${form}: exit 1 naming the addresses step, nothing under --out-root, no RPC request, and the deployer nonce is unchanged`, async () => {
      const outRoot = mkdtempSync(join(tmpdir(), 'deploy-root-'));
      const before = await nonce();
      const rpc = await countingRpc();
      let r: Awaited<ReturnType<typeof deployRunAsync>>;
      try {
        r = await deployRunAsync(rpc.url, outRoot, (p) => edit(p, value()));
      } finally {
        await rpc.close();
      }
      assert.equal(r.status, 1, r.stdout);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, 'deploy-local: reading --addresses failed (Error)\n');
      assert.ok(!r.stderr.includes(MARKER));
      assert.deepEqual(readdirSync(outRoot), []);
      assert.equal(rpc.count(), 0, 'an RPC request was sent');
      assert.equal(await nonce(), before, 'a transaction was sent');
    });
  }
}

// The address a receipt names for a deployment is read by the one strict reader before it is compared
// with the predicted one: a node answering with a bad mixed-case checksum is refused.
/** `a`'s checksummed form with the case of its first letter flipped: a mixed case that is not its checksum. */
function flip(a: string): string {
  const c = getAddress(a);
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}
test('deployLocal through a node whose receipts name the deployed address with a bad checksum: refused as a failed deployment', async () => {
  let rewritten = 0;
  const rpc = await countingRpc((method, answer) => {
    const receipt = answer.result as { contractAddress?: string | null } | null | undefined;
    if (method === 'eth_getTransactionReceipt' && receipt?.contractAddress) { receipt.contractAddress = flip(receipt.contractAddress); rewritten += 1; }
  });
  try {
    await assert.rejects(deployLocal(rpc.url, OUT, roles()), /^Error: deployment failed$/);
  } finally {
    await rpc.close();
  }
  assert.ok(rewritten >= 1, 'no receipt was rewritten');
});

// checkDeployedCode reads the address it is given with the one strict reader before it asks for code.
test('checkDeployedCode given a malformed address: refused with a fixed message before any code is read', async () => {
  const artifact = { deployedBytecode: '0x00', immutableRanges: [] } as never;
  for (const [form, bad] of [['zero', `0x${'0'.repeat(40)}`], ['a bad checksum', flip('0x00000000000000000000000000000000000a1b2c')], ['a marker', 'CODE-ADDRESS-MARKER']] as const) {
    const asked: string[] = [];
    const pub = { getCode: async ({ address }: { address: Hex }) => { asked.push(address); return '0x00' as Hex; } };
    await assert.rejects(checkDeployedCode(pub, bad as Hex, 'MockUSDC', artifact), (err: unknown) => err instanceof Error && err.message === 'MockUSDC: the deployed address is not an address', form);
    assert.deepEqual(asked, [], `code was read for ${form}`);
  }
});
