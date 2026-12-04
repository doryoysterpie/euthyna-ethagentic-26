// Local chain setup for the order runner:
//   node scripts/deploy-local.ts [--rpc http://127.0.0.1:8545] [--contracts-out ../../contracts/out]
//                                [--manifest ../../deployment-manifest.anvil.json] [--chain-env ../../docker/chain.env]
// Deploys MockUSDC and SettlementVault on a local Anvil chain (chain 31337 only), funds the vault with
// 1,000 mUSDC, writes the deployment manifest, and writes docker/chain.env so the services sign records
// for the deployed vault. Restart the containers after running it.

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadPinned } from '../src/config.ts';
import { deployLocal } from '../src/chain/contracts.ts';
import { writeDeployOutputs } from '../src/chain/outputs.ts';

const root = resolve(import.meta.dirname, '../../..');
const { values } = parseArgs({
  options: {
    rpc: { type: 'string', default: 'http://127.0.0.1:8545' },
    'contracts-out': { type: 'string', default: resolve(root, 'contracts/out') },
    manifest: { type: 'string', default: resolve(root, 'deployment-manifest.anvil.json') },
    'chain-env': { type: 'string', default: resolve(root, 'docker/chain.env') },
    addresses: { type: 'string', default: resolve(root, 'docker/addresses.json') },
  },
});

const pinned = loadPinned(values.addresses);
const manifest = await deployLocal(values.rpc, values['contracts-out'], {
  bankAuthority: pinned.bankAuthority,
  releaseAuthority: pinned.releaseAuthority,
  buyerAgent: pinned.buyerAgent,
});
// The manifest also pins each provider's signer and payout recipient, the form verifyctl reads.
const providers = {
  alpha: { signer: pinned.providers.alpha.signer, payoutRecipient: pinned.providers.alpha.payout },
  beta: { signer: pinned.providers.beta.signer, payoutRecipient: pinned.providers.beta.payout },
};
writeDeployOutputs({ manifest: values.manifest, chainEnv: values['chain-env'] }, manifest, { ...manifest, providers });
console.log(JSON.stringify(manifest));
