// Local chain setup for the order runner:
//   node scripts/deploy-local.ts [--rpc http://127.0.0.1:8545] [--contracts-out ../../contracts/out]
//                                [--manifest ../../deployment-manifest.anvil.json] [--chain-env ../../docker/chain.env]
//                                [--addresses ../../docker/addresses.json] [--versions ../../.deployments]
// Deploys MockUSDC and SettlementVault on a local Anvil chain (chain 31337 only), funds the vault with
// 1,000 mUSDC, and publishes the deployment manifest and docker/chain.env (so the services sign records
// for the deployed vault) as one version under .deployments/, swapped in with one rename; the two
// paths are links through .deployments/current. A failed directory flush after the swap is reported
// as published and not flushed, with exit 1. Restart the containers after running it. No argument is
// ever printed: a bad option exits 2 with the usage line, and a failure names its step and the
// error's kind only.

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadPinned } from '../src/config.ts';
import { deployLocal } from '../src/chain/contracts.ts';
import { pinsOf } from '../src/chain/manifest.ts';
import { writeDeployOutputs } from '../src/chain/outputs.ts';

const root = resolve(import.meta.dirname, '../../..');
const USAGE = 'usage: deploy-local.ts [--rpc http(s)://...] [--contracts-out DIR] [--manifest PATH] [--chain-env PATH] [--addresses PATH] [--versions DIR]';
/** Exits 2 with the usage line; the arguments given are never printed. */
function usage(): never {
  console.error(USAGE);
  process.exit(2);
}
let parsed;
try {
  parsed = parseArgs({
    options: {
      rpc: { type: 'string', default: 'http://127.0.0.1:8545' },
      'contracts-out': { type: 'string', default: resolve(root, 'contracts/out') },
      manifest: { type: 'string', default: resolve(root, 'deployment-manifest.anvil.json') },
      'chain-env': { type: 'string', default: resolve(root, 'docker/chain.env') },
      addresses: { type: 'string', default: resolve(root, 'docker/addresses.json') },
      versions: { type: 'string', default: resolve(root, '.deployments') },
    },
  });
} catch {
  usage();
}
const { values } = parsed;
if (!URL.canParse(values.rpc) || !['http:', 'https:'].includes(new URL(values.rpc).protocol)) usage();

/** A failure printed by its step and the error's kind only, never its message, which can carry the URL. */
function fail(step: string, err: unknown): never {
  console.error(`deploy-local: ${step} failed (${err instanceof Error ? err.constructor.name : typeof err})`);
  process.exit(1);
}

let pinned;
try {
  pinned = loadPinned(values.addresses);
} catch (err) {
  fail('reading --addresses', err);
}
let manifest;
try {
  manifest = await deployLocal(values.rpc, values['contracts-out'], {
    bankAuthority: pinned.bankAuthority,
    releaseAuthority: pinned.releaseAuthority,
    buyerAgent: pinned.buyerAgent,
  });
} catch (err) {
  fail('the deployment through --rpc', err);
}
// The manifest also pins each provider's signer and payout recipient, the form verifyctl reads.
const providers = pinsOf(pinned);
let published;
try {
  published = writeDeployOutputs({ manifest: values.manifest, chainEnv: values['chain-env'], versions: values.versions }, manifest, { ...manifest, providers });
} catch (err) {
  fail('publishing the deployment outputs', err);
}
console.log(JSON.stringify(manifest));
if (!published.flushed) {
  console.error('deploy-local: the deployment outputs are published; a directory flush failed, so they may not survive a crash');
  process.exitCode = 1;
}
