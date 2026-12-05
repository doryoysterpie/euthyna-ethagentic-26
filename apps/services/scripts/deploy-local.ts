// Local chain setup for the order runner:
//   node scripts/deploy-local.ts [--rpc http://127.0.0.1:8545] [--contracts-out ../../contracts/out]
//                                [--addresses ../../docker/addresses.json] [--out-root ../../.deployments]
// Deploys MockUSDC and SettlementVault on a local Anvil chain (chain 31337 only), funds the vault with
// 1,000 mUSDC, and writes the deployment manifest and chain.env (so the services sign records for the
// deployed vault) into a new directory <out-root>/<chainId>-<vault>, which it creates itself: a
// directory or file already at that path is refused. Before it sends any transaction it checks both
// contract artifacts (loadArtifact), reads --addresses, reads the chain ID and the vault address the
// deployment will produce, checks that the deployment directory is free and makes a staging directory
// beside it; a refusal at any of these sends nothing. Both files are written into the staging
// directory and read back, and the staging directory is then renamed to the deployment directory
// (outputs.ts). A deployment that fails, or produces another vault address, removes the staging
// directory. The directory's path is the only line printed on stdout; give it to Compose as
// EUTHYNA_DEPLOYMENT_DIR and to the order runner as --deployment. A failed directory flush is reported
// as published and not flushed, with exit 1. No argument is ever printed: a bad option exits 2 with the
// usage line, and a failure names its step and the error's kind only.

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadPinned } from '../src/config.ts';
import { deployLocal, loadArtifact, predictLocalDeployment } from '../src/chain/contracts.ts';
import { parseManifest, pinsOf } from '../src/chain/manifest.ts';
import { discardStage, publishDeployment, stageDeployment, type Stage } from '../src/chain/outputs.ts';

const root = resolve(import.meta.dirname, '../../..');
const USAGE = 'usage: deploy-local.ts [--rpc http(s)://...] [--contracts-out DIR] [--addresses PATH] [--out-root DIR]';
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
      addresses: { type: 'string', default: resolve(root, 'docker/addresses.json') },
      'out-root': { type: 'string', default: resolve(root, '.deployments') },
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

try {
  loadArtifact(values['contracts-out'], 'MockUSDC');
  loadArtifact(values['contracts-out'], 'SettlementVault');
} catch (err) {
  fail('reading the contract artifacts in --contracts-out', err);
}
let pinned;
try {
  pinned = loadPinned(values.addresses);
} catch (err) {
  fail('reading --addresses', err);
}
let predicted;
try {
  predicted = await predictLocalDeployment(values.rpc);
} catch (err) {
  fail('reading the chain through --rpc', err);
}
let staged: Stage;
try {
  staged = stageDeployment(resolve(values['out-root']), predicted);
} catch (err) {
  fail('creating the deployment directory under --out-root', err);
}
let manifest;
try {
  manifest = await deployLocal(values.rpc, values['contracts-out'], {
    bankAuthority: pinned.bankAuthority,
    releaseAuthority: pinned.releaseAuthority,
    buyerAgent: pinned.buyerAgent,
  });
} catch (err) {
  discardStage(staged);
  fail('the deployment through --rpc', err);
}
// The manifest also pins each provider's signer and payout recipient, the form verifyctl reads.
const providers = pinsOf(pinned);
let published;
try {
  published = publishDeployment(staged, manifest, { ...manifest, providers }, parseManifest);
} catch (err) {
  fail('publishing the deployment outputs', err);
}
console.log(published.dir);
if (!published.flushed) {
  console.error('deploy-local: the deployment outputs are published; a directory flush failed, so they may not survive a crash');
  process.exitCode = 1;
}
