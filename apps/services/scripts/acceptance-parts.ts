export interface RequiredPart { stage: string; part: string }

export function caseStatus(required: RequiredPart[], observed: { part: string; ok: boolean }[], stages: Set<string>) {
  if (!observed.length) return 'NOT RUN';
  if (observed.some(part => !part.ok)) return 'FAIL';
  const seen = new Set(observed.map(part => part.part));
  const missing = required.filter(part => !seen.has(part.part));
  if (missing.some(part => stages.has(part.stage))) return 'FAIL';
  return missing.length ? 'PARTIAL' : 'PASS';
}

export function imageFor(project: string) {
  return `local-services:${project}`;
}

export function storeIsolationLine(line: string) {
  return /^vault-release (opens its own store$|opening its own store failed$)|^buyer-agent opening \/data\/vault\/vault\.sqlite /.test(line);
}

export function keyIsolationLine(line: string) {
  return /^\S+ (holds only: |holds unexpected key names$|has no test clock offset$|sets TEST_CLOCK_OFFSET_SECONDS|has no mounted secret file$|mounted secret check failed$|holds no deployer or relayer key$|deployer or relayer key check failed$)/.test(line)
    || /^\S+: listing its key names failed or printed nothing$/.test(line);
}

export function completed(statuses: string[]) {
  return statuses.length > 0 && statuses.every(status => status === 'PASS');
}
