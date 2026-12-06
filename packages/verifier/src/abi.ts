import { PINNED_ABI } from '../.build/shared/index.js'

// Stage 3 encodes and decodes with the pinned ABIs in packages/shared/src/pinned-abi.ts, the module
// the services' deploy, settle, read-back and order runner use: the forge build of contracts/src
// with internalType left out. decimals is MockUSDC's own entry, pure as forge compiles it.
function pick<A extends readonly { type: string; name?: string }[], T extends string, N extends string>(abi: A, type: T, name: N): Extract<A[number], { type: T; name: N }> {
  const found = abi.filter(e => e.type === type && e.name === name)
  if (found.length !== 1) throw Error(`the pinned ABI holds no single ${type} ${name}`)
  return found[0] as Extract<A[number], { type: T; name: N }>
}
export const vaultAbi = [...PINNED_ABI.SettlementVault, pick(PINNED_ABI.MockUSDC, 'function', 'decimals')] as const
export const transferAbi = [pick(PINNED_ABI.MockUSDC, 'event', 'Transfer')] as const
export const settlementAbi = [pick(PINNED_ABI.SettlementVault, 'function', 'settleOrder')] as const
