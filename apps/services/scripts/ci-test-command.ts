import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

export async function countTests(lines: AsyncIterable<string> | Iterable<string>, keys: boolean) {
  const counts = new Map<string, number>();
  let cleanKeys = false;
  const locations = new Set<string>();
  for await (const line of lines) {
    const text = stripVTControlCharacters(line).trim();
    const location = /apps\/services\/(?:test|scripts)\/[a-z0-9-]+\.test\.ts:\d+(?::\d+)?/i.exec(text);
    if (location) locations.add(location[0]);
    const match = /^(?:[ℹ#] )?(tests|pass|fail) (\d+)$/.exec(text);
    if (match) {
      if (counts.has(match[1]!)) throw new Error('duplicate test count');
      counts.set(match[1]!, Number(match[2]));
    }
    if (text === 'key tests: exit 0; runs of 64 hexadecimal digits in the test output: 0') cleanKeys = true;
  }
  const tests = counts.get('tests');
  if (!tests || !Number.isSafeInteger(tests) || counts.get('pass') !== tests || counts.get('fail') !== 0) {
    const numbers = ['tests', 'pass', 'fail'].map(k => k + ' ' + (counts.get(k) ?? 'missing'));
    throw new Error('missing or failed tests: ' + [...numbers, ...locations].join(', '));
  }
  if (keys && !cleanKeys) throw new Error('missing clean key test summary');
  return tests;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || (mode !== 'keys' && mode !== 'services')) throw new Error('choose keys or services');
  const args = mode === 'keys' ? ['test:keys'] : ['--filter', '@euthyna/services', 'test'];
  const child = spawn('pnpm', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  const [closed, tests] = await Promise.all([once(child, 'close'), countTests(createInterface({ input: child.stdout }), mode === 'keys')]);
  if (closed[0] !== 0) throw new Error('test command failed');
  console.log(`${mode}: tests ${tests}, pass ${tests}, fail 0`);
}
