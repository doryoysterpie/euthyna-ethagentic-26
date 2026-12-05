import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { Invoice } from '@euthyna/shared';
import type { WireAuditBundle } from '../buyer/flow.ts';
import { findLeaks, invoiceValueNeedles, type Needle } from './leak.ts';
import { decodeSettleCalldata, envelopeOf, expectationOf, type SettlementExpectation } from './settle.ts';

// What the order runner checks before it sends settleOrder: the winner and fee the scenario
// expects, the order it created, the signed records' agreement on payout and fee, an audit bundle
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
  bundle: WireAuditBundle;
  winner: string;
  createdOrderId: Hex;
  expect: { winner: string; fee: bigint };
  invoice: Invoice;
  vaultAbi: Abi;
  calldataNeedles: readonly Needle[];
}): PreSettle {
  const { bundle, expect } = args;
  const checks = {
    winner: args.winner === expect.winner,
    bundleHoldsNoValue: findLeaks(JSON.stringify(bundle), invoiceValueNeedles(args.invoice)).length === 0,
    recordsAgree: false,
    orderId: false,
    fee: false,
    calldataClean: false,
  };
  let expectation: SettlementExpectation;
  let calldata: Hex;
  try {
    expectation = expectationOf(bundle);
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
