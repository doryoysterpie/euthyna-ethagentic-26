import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { Invoice } from '@euthyna/shared';
import type { WireAuditBundle } from '../buyer/flow.ts';
import { findLeaks, invoiceValueNeedles, type Needle } from './leak.ts';
import type { Manifest } from './manifest.ts';
import { decodeSettleCalldata, envelopeOf, expectationOf, type SettlementExpectation } from './settle.ts';
import { localStages, passed } from './verifier.ts';

// What the order runner checks before it sends settleOrder. stage1 and stage2 are verifyctl's own
// Stages 1 and 2 (src/chain/verifier.ts) on the bundle and the host manifest. The checks that rely on
// the records (the winner the scenario expects, the created order, the fee, calldata with none of the
// needles) run only when both stages pass, and are false otherwise. bundleHoldsNoValue scans the
// bundle for invoice values. Nothing is sent unless every check passes.

export interface PreSettle {
  readonly checks: {
    stage1: boolean;
    stage2: boolean;
    winner: boolean;
    bundleHoldsNoValue: boolean;
    orderId: boolean;
    fee: boolean;
    calldataClean: boolean;
  };
  readonly expectation?: SettlementExpectation;
  readonly calldata?: Hex;
}

export async function preSettleChecks(args: {
  manifest: Manifest;
  bundle: WireAuditBundle;
  createdOrderId: Hex;
  expect: { winner: string; fee: bigint };
  invoice: Invoice;
  vaultAbi: Abi;
  calldataNeedles: readonly Needle[];
}): Promise<PreSettle> {
  const { bundle, expect } = args;
  const text = JSON.stringify(bundle);
  const checks = {
    stage1: false,
    stage2: false,
    winner: false,
    bundleHoldsNoValue: findLeaks(text, invoiceValueNeedles(args.invoice)).length === 0,
    orderId: false,
    fee: false,
    calldataClean: false,
  };
  let stages;
  try {
    stages = await localStages(args.manifest, text);
  } catch {
    return { checks };
  }
  checks.stage1 = stages.stage1.status === 'PASS';
  checks.stage2 = stages.stage2.status === 'PASS';
  if (!passed(stages)) return { checks };
  const expectation = expectationOf(args.manifest, bundle);
  const calldata = encodeFunctionData({ abi: args.vaultAbi, functionName: 'settleOrder', args: [envelopeOf(bundle)] });
  checks.winner = stages.winner === expect.winner;
  checks.orderId = expectation.orderId.toLowerCase() === args.createdOrderId.toLowerCase();
  checks.fee = expectation.fee === expect.fee;
  const decoded = JSON.stringify(decodeSettleCalldata(args.vaultAbi, calldata));
  checks.calldataClean = findLeaks(calldata, args.calldataNeedles).length === 0 && findLeaks(decoded, args.calldataNeedles).length === 0 && !/verdict/i.test(decoded);
  return { checks, expectation, calldata };
}
