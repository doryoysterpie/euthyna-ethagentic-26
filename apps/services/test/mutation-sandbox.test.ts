import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { test } from 'node:test';

test('mutation cleanup stays in a dedicated service output directory', () => {
  const root = resolve(import.meta.dirname, '..');
  const config = JSON.parse(readFileSync(resolve(root, 'stryker.config.json'), 'utf8'));
  const sandbox = resolve(root, config.tempDirName);
  const report = resolve(root, config.jsonReporter.fileName);
  assert.ok(sandbox.startsWith(resolve(root, 'out', 'stryker') + sep), 'mutation cleanup must stay inside the service mutation output');
  assert.ok(report !== sandbox && !report.startsWith(sandbox + sep), 'the mutation report must survive sandbox cleanup');
});
