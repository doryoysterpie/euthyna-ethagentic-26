import { parseAbi, type Abi } from 'viem'
import { recordTypes } from '../.build/shared/index.js'
import { types } from './input.js'

export const vaultAbi = parseAbi([
  'event OrderSettled(bytes32 indexed orderId, bytes32 evidenceBundleHash, address payoutRecipient, uint256 agreedFee)',
  'function anchoredEvidence(bytes32) view returns (bytes32)', 'function settledOrders(bytes32) view returns (bool)',
  'function bankAuthority() view returns (address)', 'function releaseAuthority() view returns (address)',
  'function paymentToken() view returns (address)', 'function decimals() view returns (uint8)',
])
export const transferAbi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const envelopeParts = [
  ['mandate',types.mandate], ['winningQuote',types.beta], ['acceptance',types.acceptance],
  ['releaseReceipt',types.releaseReceipt], ['result',types.result],
] as const
export const settlementAbi = [{
  type: 'function', name: 'settleOrder', stateMutability: 'nonpayable', outputs: [],
  inputs: [{ name: 'env', type: 'tuple', components: envelopeParts.map(([name,type]) => ({
    name, type: 'tuple', components: [
      { name: 'message', type: 'tuple', components: recordTypes[type] }, { name: 'signature', type: 'bytes' },
    ],
  })) }],
}] satisfies Abi
