import { formatUnits } from 'viem'

export function formatFee(baseUnits: string, decimals: number | null, manifestDecimals: number) {
  return formatUnits(BigInt(baseUnits), decimals ?? manifestDecimals)
}
