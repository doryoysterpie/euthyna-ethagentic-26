import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { Invoice } from '@euthyna/shared';
import type { WireAuditBundle } from '../buyer/flow.ts';
import { findLeaks, invoiceValueNeedles, type Needle } from './leak.ts';
import type { Manifest } from './manifest.ts';
import { decodeSettleCalldata, envelopeOf, expectationOf, selectedProvider, type SettlementExpectation } from './settle.ts';

// What the order runner checks before it sends settleOrder: the winner and fee the scenario
// expects, the winner taken from the signed acceptance's selected quote and checked against the
// manifest's pins (never from the buyer's unsigned label), the order it created, the signed records'
// agreement with the pinned payout and the fee, an audit bundle
// that holds no invoice value, and calldata, encoded here, that carries none of the needles. Nothing
// is sent unless every check passes.

export interface PreSettle {
  readonly checks: {
    winner: boolean;
    bundleHoldsNoValue: boolean;
    recordsAgree: boolean;
    orderId: boolean;
    fee: boolean;
    calldataClean: boolean;
  };
  readonly expectation?: SettlementExpectation;
  readonly calldata?: Hex;
}

export function preSettleChecks(args: {
  manifest: Manifest;
  bundle: WireAuditBundle;
  createdOrderId: Hex;
  expect: { winner: string; fee: bigint };
  invoice: Invoice;
  vaultAbi: Abi;
  calldataNeedles: readonly Needle[];
}): PreSettle {
  const { bundle, expect } = args;
  const checks = {
    winner: false,
    bundleHoldsNoValue: findLeaks(JSON.stringify(bundle), invoiceValueNeedles(args.invoice)).length === 0,
    recordsAgree: false,
    orderId: false,
    fee: false,
    calldataClean: false,
  };
  let expectation: SettlementExpectation;
  let calldata: Hex;
  try {
    checks.winner = selectedProvider(args.manifest, bundle).name === expect.winner;
    expectation = expectationOf(args.manifest, bundle);
    calldata = encodeFunctionData({ abi: args.vaultAbi, functionName: 'settleOrder', args: [envelopeOf(bundle)] });
  } catch {
    return { checks };
  }
  checks.recordsAgree = true;
  checks.orderId = expectation.orderId.toLowerCase() === args.createdOrderId.toLowerCase();
  checks.fee = expectation.fee === expect.fee;
  const decoded = JSON.stringify(decodeSettleCalldata(args.vaultAbi, calldata));
  checks.calldataClean = findLeaks(calldata, args.calldataNeedles).length === 0 && findLeaks(decoded, args.calldataNeedles).length === 0 && !/verdict/i.test(decoded);
  return { checks, expectation, calldata };
}
