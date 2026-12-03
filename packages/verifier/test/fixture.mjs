import { readFileSync } from 'node:fs'
import { getContractAddress } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
export const fixture = JSON.parse(readFileSync(new URL('../../shared/fixtures/order-fixture.json', import.meta.url)))
const a = fixture.accounts
export const manifest = {
  chainId: fixture.domain.chainId, settlementVault: fixture.domain.verifyingContract,
  mockUSDC: getContractAddress({ from: a.bankAuthority, nonce: 1n }), paymentTokenDecimals: 6,
  bankAuthority: a.bankAuthority, releaseAuthority: a.releaseAuthority, buyerAgent: a.buyerAgent,
  providers: { alpha: { signer: a.alphaSigner, payoutRecipient: a.alphaPayout }, beta: { signer: a.betaSigner, payoutRecipient: a.betaPayout } },
}
export function bundle() {
  const { domain, records, openings, decisionRationale } = fixture
  return structuredClone({ domain, records, openings, decisionRationale })
}
export const account = addressIndex => mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex })
export const zero = '0x' + '00'.repeat(32)
export function codes(stage) { return stage.failures.map(f => f.code + ' ' + f.subject) }
