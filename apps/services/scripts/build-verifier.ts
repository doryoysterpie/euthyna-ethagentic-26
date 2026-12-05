// Builds packages/verifier (its own install and build) so that the order runner's host checks can
// call the functions verifyctl runs for Stages 1 and 2. Run before the services typecheck and tests.

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const dir = resolve(import.meta.dirname, '../../../packages/verifier');
for (const args of [['install', '--frozen-lockfile'], ['run', 'build']]) {
  try {
    execFileSync('pnpm', ['--dir', dir, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  } catch {
    console.error(`build-verifier: pnpm ${args[0]} in packages/verifier failed`);
    process.exit(1);
  }
}
