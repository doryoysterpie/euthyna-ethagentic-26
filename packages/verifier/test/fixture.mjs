import { readFileSync } from 'node:fs'
import { getContractAddress } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { parse } from 'lossless-json'

export const fixture = parse(
  readFileSync(new URL('../node_modules/@euthyna/shared/fixtures/order-fixture.json', import.meta.url), 'utf8'),
  null,
  BigInt,
)
fixture.domain.chainId = Number(fixture.domain.chainId)
fixture.openings.result.verdictCode = Number(fixture.openings.result.verdictCode)
for (const key of ['alpha', 'beta']) {
  fixture.records[key].message.requiredFieldCount = Number(fixture.records[key].message.requiredFieldCount)
}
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
// A bundle as JSON text: its bigints are the fees and times, which the bundle's JSON holds as decimal strings.
export const wire = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v)
export const account = addressIndex => mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex })
export const zero = '0x' + '00'.repeat(32)
export function codes(stage) { return stage.failures.map(f => f.code + ' ' + f.subject) }
