import { parseStrictJson } from './strict-json.ts';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

// Judgements and output hygiene for scripts/sepolia-rehearse.ts. The run's console lines and its
// summary.json pass through redact(), which removes every configured secret (RPC URLs and keys,
// bare or 0x-prefixed, any case) and any URL, so neither reaches the output.

/** The parts of an RPC URL that may carry an API key on their own: path segments and query values of 8 characters or more. */
function urlParts(u: string): string[] {
  try {
    const url = new URL(u);
    return [...url.pathname.split('/'), ...url.searchParams.values()].filter((p) => p.length >= 8);
  } catch {
    return [];
  }
}

/** The secret values a run holds: each RPC URL and its key-bearing parts, each private key in the environment, and any it generates. */
export function secretsOf(env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] {
  const urls = [env.FORK_RPC_URL, ...(env.SEPOLIA_RPC_URL ?? '').split(',')].map((u) => u?.trim() ?? '').filter((u) => u.length > 0);
  return [...urls, ...urls.flatMap(urlParts), env.DEPLOYER_PRIVATE_KEY ?? '', env.RELAYER_PRIVATE_KEY ?? '', ...extra].filter((s) => s.length > 0);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `text` with every secret, bare or 0x-prefixed and in any case, and every URL replaced. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    const bare = s.replace(/^0x/i, '');
    if (bare.length < 8) continue;
    out = out.replace(new RegExp(escape(bare), 'gi'), '<redacted>');
  }
  return out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>|,]+/gi, '<url>');
}

export interface Ran {
  readonly status: number;
  readonly stdout: string;
}

export interface OrderRun {
  readonly ok: boolean;
  readonly winner?: string;
  readonly fee?: string;
  readonly txHash?: string;
  readonly saved?: string;
}

/** An order run settled as expected: run-order exited 0 and its result line reports every check, the expected winner and fee, a transaction and a saved directory. */
export function orderSettled(run: Ran, expect: { winner: string; fee: string }): { settled: boolean; result?: OrderRun } {
  const line = run.stdout.split('\n').find((l) => l.startsWith('{"scenario"'));
  let result: OrderRun | undefined;
  try {
    result = line === undefined ? undefined : (parseStrictJson(line) as OrderRun);
  } catch {
    result = undefined;
  }
  const settled =
    run.status === 0 &&
    result?.ok === true &&
    result.winner === expect.winner &&
    result.fee === expect.fee &&
    typeof result.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(result.txHash) &&
    typeof result.saved === 'string' && result.saved.length > 0;
  return result === undefined ? { settled } : { settled, result };
}

/** verifyctl passed all three stages: it exited 0 and its report shows PASS for Stages 1, 2 and 3. */
export function verifyPassed(run: Ran): { passed: boolean; stages: string } {
  try {
    const rep = parseStrictJson(run.stdout) as Record<'stage1' | 'stage2' | 'stage3', { status?: unknown } | undefined>;
    const stages = [rep.stage1, rep.stage2, rep.stage3].map((x) => String(x?.status)).join(', ');
    return { passed: run.status === 0 && stages === 'PASS, PASS, PASS', stages };
  } catch {
    return { passed: false, stages: 'no report' };
  }
}

/** Writes `text` to a temporary file beside `path` and renames it over `path`: a failed write leaves the old file and no other. */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: 'wx' });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
