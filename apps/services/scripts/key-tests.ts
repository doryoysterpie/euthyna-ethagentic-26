// Runs the key tests and scans everything the test runner prints, assertion output and failed
// tests included. Each run of 64 hexadecimal digits, with or without 0x, is replaced before the
// output is shown, and the run fails when there is one. Only the count is reported.
// Usage: node scripts/key-tests.ts [test files...]

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const HEX64 = /(?:0x)?[0-9a-fA-F]{64,}/g;
const files = process.argv.length > 2 ? process.argv.slice(2) : ['generate-keys.test.ts', 'check-isolation.test.ts'].map((f) => join(import.meta.dirname, f));
const r = spawnSync(process.execPath, ['--test', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
const count = output.match(HEX64)?.length ?? 0;
process.stdout.write(output.replace(HEX64, '<64 hex digits removed>'));
console.log(`key tests: exit ${r.status ?? r.signal}; runs of 64 hexadecimal digits in the test output: ${count}`);
process.exitCode = r.status === 0 && count === 0 ? 0 : 1;
