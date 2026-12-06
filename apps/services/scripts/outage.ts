// RPC outage modes for verifyctl on a settled bundle, on demand, through three local switchable
// endpoints in front of the chain at --rpc:
//
//   node scripts/outage.ts --rpc URL --manifest PATH --bundle PATH --tx HASH --out DIR
//                          [--mode failover|unconfirmed|cached|all]
//
//   failover     endpoint 1 down, endpoint 2 stalls, endpoint 3 up; verifyctl reads the settlement
//                through endpoint 3 and saves its receipt cache to <DIR>/<bundle name>.receipt-cache.json.
//   unconfirmed  all three down; verifyctl checks Stages 1 and 2 and cannot confirm Stage 3.
//   cached       all three down; verifyctl plays back the saved receipt cache for Stage 3.
//   all          the three modes above, in that order (the default).
//
// Each mode prints one JSON line: the endpoint states and counts, the three stage statuses, and the
// status lines exactly as verifyctl printed them. VERIFYCTL overrides the verifyctl path.
// For the order runner, start `rpc-switch.ts serve`, switch endpoints with `rpc-switch.ts set`, and
// pass the three endpoint URLs to run-order.ts as three --rpc options.

import { parseStrictJson } from '../src/chain/strict-json.ts';
import { spawn } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { startRpcSwitch, type EndpointView, type RpcSwitch } from './rpc-switch.ts';

export type OutageMode = 'failover' | 'unconfirmed' | 'cached';
export const OUTAGE_MODES: readonly OutageMode[] = ['failover', 'unconfirmed', 'cached'];

interface Stage { status: string; failures: { code: string; subject: string }[]; blockNumber?: string; reason?: string }
export interface OutageResult {
  readonly mode: OutageMode;
  readonly endpoints: readonly (EndpointView & { tried: number; carried: number })[];
  readonly stages: readonly [Stage, Stage, Stage];
  readonly statusLines: readonly string[];
  readonly exitCode: number;
}

export interface OutageInput {
  readonly verifyctl: string;
  readonly manifest: string;
  readonly bundle: string;
  readonly tx: string;
  readonly out: string;
}

/** What each mode must show: verifyctl's three stage statuses, and whether it exits 0. */
export const EXPECTED: Readonly<Record<OutageMode, { readonly stages: readonly string[]; readonly exitZero: boolean }>> = {
  failover: { stages: ['PASS', 'PASS', 'PASS'], exitZero: true },
  unconfirmed: { stages: ['PASS', 'PASS', 'UNCONFIRMED'], exitZero: false },
  cached: { stages: ['PASS', 'PASS', 'CACHED'], exitZero: false },
};

/**
 * Each way a mode's result departs from what the mode must show; empty when it shows it. The
 * endpoint use is part of the mode: in failover endpoints 1 and 2 must each have been tried and
 * carried nothing, and endpoint 3 must have carried the reads; with all three down each must have
 * been tried and carried nothing; in cached playback none may have been contacted.
 */
export function departures(r: OutageResult): string[] {
  const out: string[] = [];
  const want = EXPECTED[r.mode];
  const got = r.stages.map((s) => s?.status);
  if (got.join() !== want.stages.join()) out.push(`stages ${got.join(', ')}`);
  if ((r.exitCode === 0) !== want.exitZero) out.push(`verifyctl exit ${r.exitCode}`);
  const [one, two, three] = r.endpoints;
  const endpointsOk =
    one !== undefined && two !== undefined && three !== undefined &&
    (r.mode === 'failover'
      ? one.tried > 0 && one.carried === 0 && two.tried > 0 && two.carried === 0 && three.carried > 0
      : r.mode === 'unconfirmed'
        ? r.endpoints.every((e) => e.tried > 0 && e.carried === 0)
        : r.endpoints.every((e) => e.tried === 0));
  if (!endpointsOk) out.push(`endpoint use ${JSON.stringify(r.endpoints.map(({ tried, carried }) => ({ tried, carried })))}`);
  if (r.mode !== 'failover' && r.statusLines.length !== 4) out.push(`${r.statusLines.length} status lines`);
  return out;
}

/** Whether an order runner settled: it exited 0 and its result line reports every check passed and a transaction. */
export function runnerSettled(run: { status: number; stdout: string }): boolean {
  if (run.status !== 0) return false;
  const hash = /^0x[0-9a-f]{64}$/i;
  try {
    const records = run.stdout.split('\n').filter(line => line.startsWith('{"scenario"')).map(line => parseStrictJson(line) as { ok?: boolean; settlementTx?: string; txHash?: string });
    const results = records.filter(record => !(record.ok === undefined && typeof record.settlementTx === 'string' && hash.test(record.settlementTx)));
    return results.length === 1 && results[0]!.ok === true && typeof results[0]!.txHash === 'string' && hash.test(results[0]!.txHash);
  } catch {
    return false;
  }
}

export const cachePathFor = (input: OutageInput) => join(input.out, `${basename(input.bundle, '.json')}.receipt-cache.json`);

/** Sets the endpoints for `mode`, runs verifyctl once, and reports what each endpoint saw. */
export async function runMode(sw: RpcSwitch, mode: OutageMode, input: OutageInput): Promise<OutageResult> {
  mkdirSync(input.out, { recursive: true });
  const cache = cachePathFor(input);
  const pending = mode === 'failover' ? mkdtempSync(join(input.out, '.cache-')) : undefined;
  const next = pending && join(pending, 'receipt.json');
  const base = ['verify', '--manifest', input.manifest, '--bundle', input.bundle, '--tx', input.tx];
  const viaSwitch = sw.urls.flatMap((u) => ['--rpc', u]);
  let chain: string[];
  if (mode === 'failover') {
    sw.set(1, 'down');
    sw.set(2, 'stall');
    sw.set(3, 'up');
    chain = [...viaSwitch, '--save-cache', next!];
  } else {
    sw.set('all', 'down');
    chain = mode === 'cached' ? ['--cache', cache] : viaSwitch;
  }
  try {
    const before = sw.view();
    // verifyctl runs as a child process, so the switch in this process keeps answering meanwhile.
    const { status, stdout, stderr } = await spawnAsync(process.execPath, [input.verifyctl, ...base, ...chain]);
    const after = sw.view();
    let report: { stage1: Stage; stage2: Stage; stage3: Stage; statusLines: string[] };
    try {
      report = parseStrictJson(stdout) as typeof report;
    } catch {
      throw new Error(`verifyctl printed no report in mode ${mode} (exit ${status}, ${stderr === '' ? 'nothing' : 'text'} on stderr)`);
    }
    if (next && status === 0) {
      if (!existsSync(next) || !statSync(next).isFile() || statSync(next).size === 0) throw new Error('receipt cache was not saved');
      renameSync(next, cache);
    }
    return {
      mode,
      endpoints: after.map((e, i) => ({ ...e, tried: e.received - before[i]!.received, carried: e.forwarded - before[i]!.forwarded })),
      stages: [report.stage1, report.stage2, report.stage3],
      statusLines: report.statusLines,
      exitCode: status,
    };
  } finally {
    if (pending) rmSync(pending, { recursive: true, force: true });
  }
}

function spawnAsync(cmd: string, args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', fail);
    p.on('close', (code) => ok({ status: code ?? 1, stdout, stderr }));
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      rpc: { type: 'string' },
      manifest: { type: 'string' },
      bundle: { type: 'string' },
      tx: { type: 'string' },
      out: { type: 'string' },
      mode: { type: 'string', default: 'all' },
    },
  });
  const { rpc, manifest, bundle, tx, out, mode } = values;
  if (!rpc || !manifest || !bundle || !tx || !out) throw new Error('usage: outage.ts --rpc URL --manifest PATH --bundle PATH --tx HASH --out DIR [--mode failover|unconfirmed|cached|all]');
  const modes = mode === 'all' ? OUTAGE_MODES : OUTAGE_MODES.filter((m) => m === mode);
  if (modes.length === 0) throw new Error(`--mode must be ${OUTAGE_MODES.join(', ')} or all`);
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  const input: OutageInput = {
    verifyctl: resolve(process.env.VERIFYCTL ?? join(repoRoot, 'packages', 'verifier', 'bin', 'verifyctl.js')),
    manifest: resolve(manifest),
    bundle: resolve(bundle),
    tx,
    out: resolve(out),
  };
  const sw = await startRpcSwitch(rpc);
  try {
    for (const m of modes) console.log(JSON.stringify(await runMode(sw, m, input)));
  } finally {
    await sw.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exitCode = 2;
  });
}
