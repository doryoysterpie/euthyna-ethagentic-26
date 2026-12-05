import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSelectedParts } from '../scripts/ci-acceptance.ts';

const plan = { CASES: ['one', 'two'], requiredParts(id: string) {
  return id === 'one' ? [{ stage: 'foundry', part: 'a' }, { stage: 'containers', part: 'b' }]
    : [{ stage: 'services', part: 'c' }];
} };
const first = { case: 'one', part: 'a', ok: true };
const second = { case: 'two', part: 'c', ok: true };

test('selected acceptance stages require every planned part exactly once', () => {
  assert.deepEqual(checkSelectedParts(plan, [second, first]), { cases: 2, parts: 2 });
  assert.throws(() => checkSelectedParts(plan, [first]), /missing acceptance part/);
  assert.throws(() => checkSelectedParts(plan, []), /missing acceptance part/);
  assert.throws(() => checkSelectedParts(plan, [first, first]), /unexpected acceptance part/);
  assert.throws(() => checkSelectedParts(plan, [first, { ...second, ok: false }]), /acceptance part failed/);
  assert.throws(() => checkSelectedParts({ CASES: [], requiredParts: () => [] }, []), /empty acceptance plan/);
});

import { countTests } from '../scripts/ci-test-command.ts';

test('CI counts require a nonempty passing suite and a clean key scan', async () => {
  const passing = ['# tests 2', '# pass 2', '# fail 0'];
  assert.equal(await countTests(passing, false), 2);
  assert.equal(await countTests([...passing, 'key tests: exit 0; runs of 64 hexadecimal digits in the test output: 0'], true), 2);
  await assert.rejects(countTests([], false), /missing or failed tests/);
  await assert.rejects(countTests(['ℹ tests 1', 'ℹ pass 0', 'ℹ fail 1'], false), /missing or failed tests/);
  await assert.rejects(countTests(passing, true), /missing clean key test summary/);
});
