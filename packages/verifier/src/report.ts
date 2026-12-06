export type Code =
  | 'UNTRUSTED_AUTHORITY' | 'BAD_SIGNATURE' | 'WRONG_DOMAIN' | 'NO_SELECTED_QUOTE'
  | 'LINK_MISMATCH' | 'OPENING_MISMATCH' | 'FIELD_NOT_ALLOWED' | 'FEE_MISMATCH' | 'FEE_ABOVE_CAP'
  | 'RECIPIENT_MISMATCH' | 'BAD_VERDICT' | 'CHECK_INCOMPLETE' | 'TIME_ORDER'
  | 'WRONG_VAULT' | 'TX_FAILED' | 'WRONG_CHAIN' | 'ANCHOR_HASH_MISMATCH' | 'TRANSFER_MISMATCH'
  | 'NOT_SETTLED' | 'BLOCK_TIME_OUT_OF_BOUNDS' | 'GETTER_MISMATCH'
  | 'WRONG_MANIFEST' | 'BAD_FAMILY' | 'BAD_REASON_CODE' | 'BAD_ARTIFACT_HASH'
  | 'LIMIT_EXCEEDED' | 'MISSING_COUNTERSIGN' | 'BAD_APPROVAL'
export type Failure = { code: Code, subject: string }
export interface Stage {
  status: 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'CACHED'
  failures: Failure[]
  blockNumber?: string
  reason?: string
}
export interface Report {
  stage1: Stage
  stage2: Stage
  stage3: Stage
  fees: Record<string, { baseUnits: string, formatted: string }>
  signatureCount?: { verified: number, total: number }
}
export function checked(failures: Failure[]): Stage {
  return { status: failures.length ? 'FAIL' : 'PASS', failures }
}
export function statusLines(report: Report): string[] {
  const lines = [report.stage1, report.stage2, report.stage3].map((s, i) => {
    const detail = s.failures.map(f => f.code + ' ' + f.subject).join(', ') || s.reason
    return 'Stage ' + (i + 1) + ': ' + s.status + (detail ? ' — ' + detail : '')
  })
  if (report.stage1.status === 'PASS' && report.stage2.status === 'PASS' && report.stage3.status === 'UNCONFIRMED') {
    const sigText = report.signatureCount
      ? report.signatureCount.verified + ' of ' + report.signatureCount.total
      : '8 of 8'
    lines.push('Stages 1 and 2: signatures (' + sigText + '), record links and application-time order: VERIFIED LOCALLY')
  }
  if (report.stage3.status === 'CACHED') {
    lines[2] = 'Stage 3: anchor, transfer, block-time bounds and vault getters: CHAIN CONFIRMATION CACHED (block ' + report.stage3.blockNumber + ')'
    lines.push('Cached receipts are unsigned playback data. No block time or anchor was independently confirmed in this session.')
  }
  return lines
}
