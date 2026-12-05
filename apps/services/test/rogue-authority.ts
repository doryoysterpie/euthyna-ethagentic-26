// Test tooling for T7c: a self-consistent order signed by fresh role keys that no manifest pins,
// settled on a vault deployed for those keys, on the chain at --rpc.
//
//   node test/rogue-authority.ts --rpc URL --out DIR
//
// Writes <DIR>/rogue-authority-bundle.json and <DIR>/rogue-authority-settlement.json (vault and
// transaction hash). The world's clock starts at T0, so the chain's time moves forward to T0 when it
// settles: run it after every other settlement on that chain.

import { saveRunFiles } from '../src/chain/outputs.ts';
import { parseArgs } from 'node:util';
import { createPublicClient, createTestClient, http, type Hex } from 'viem';
import { runOrder } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { deployLocal, localDevAccount } from '../src/chain/contracts.ts';
import { pinsOf, type Manifest } from '../src/chain/manifest.ts';
import { settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { CONTRACTS_OUT, vaultAbi } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

const { values } = parseArgs({ options: { rpc: { type: 'string' }, out: { type: 'string' } } });
if (values.rpc === undefined || values.out === undefined) throw new Error('usage: rogue-authority.ts --rpc URL --out DIR');
const rpcUrl = values.rpc;

let manifest: Manifest | undefined;
const w = await startWorld({
  deployVault: async (pinned) => {
    manifest = { ...(await deployLocal(rpcUrl, CONTRACTS_OUT, pinned)), providers: pinsOf(pinned) };
    return manifest.settlementVault;
  },
});
try {
  setQuotePolicy(w.providerDb.alpha, { fee: '2000000', requiredFields: ['vendor_id', 'payee_account_ref', 'customer_name'], quoteTtlSeconds: 600 });
  setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  const { orderId } = w.newOrder();
  const store = openStore(':memory:');
  migrateBuyerStore(store);
  const out = await runOrder(
    { domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store },
    orderId as Hex,
  );
  if (out.outcome !== 'SETTLEABLE') throw new Error(`the rogue order did not reach settlement: ${out.outcome}`);

  const latest = (await createPublicClient({ transport: http(rpcUrl) }).getBlock()).timestamp;
  const next = w.clock.nowSeconds() + 1n > latest ? w.clock.nowSeconds() + 1n : latest + 1n;
  const testClient = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
  await testClient.setNextBlockTimestamp({ timestamp: next });
  await testClient.mine({ blocks: 1 });
  const s = await settle({ rpcUrl, manifest: manifest!, vaultAbi, account: localDevAccount(31337), bundle: out.bundle });

  const published = saveRunFiles(values.out, {
    'rogue-authority-bundle.json': `${JSON.stringify(out.bundle, null, 2)}\n`,
    'rogue-authority-settlement.json': `${JSON.stringify({ orderId, settlementVault: manifest!.settlementVault, txHash: s.txHash }, null, 2)}\n`,
  });
  if (!published.flushed) throw new Error('the rogue run files were published but not flushed');
  console.log(JSON.stringify({ orderId, settlementVault: manifest!.settlementVault, txHash: s.txHash }));
} finally {
  w.close();
}
