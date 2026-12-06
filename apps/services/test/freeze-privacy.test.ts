import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { CASES, requiredParts } from '../scripts/acceptance-plan.ts';
const script = resolve(import.meta.dirname, '../scripts/freeze-evidence.ts');
const fixtureUsername = 'sample-operator-51';
function setUp() {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-evidence-'));
  const identity = join(dir, 'identity.mjs');
  writeFileSync(identity, [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const info = os.userInfo();",
    "os.userInfo = () => ({ ...info, username: " + JSON.stringify(fixtureUsername) + " });",
    "syncBuiltinESMExports();",
  ].join('\n'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const docker = join(bin, 'docker');
  writeFileSync(docker, `#!/bin/sh
case "$*" in
  *"run --rm "*"HOME=/checkout/contracts/cache/freeze-home"*"FOUNDRY_CACHE_PATH=/checkout/contracts/cache"*"--entrypoint forge "*) ;;
  *) exit 17 ;;
esac
case "$*" in
  *--match-test*) echo '[PASS] testFixtureDigestParity()' ;;
  *) if [ "$SAMPLE_EXIT" = failure ]; then echo 'plausible output'; exit 7; fi
     if [ "$SAMPLE_EXIT" = empty ]; then exit 0; fi
     printf '%s\\n' "$HOME/tool-output" '/checkout/replay' ;;
esac
`, { mode: 0o700 });
  const from = join(dir, 'from-marker-dir');
  mkdirSync(from);
  const summary = CASES.map(id => ({ case: id, status: 'PASS',
    parts: requiredParts(id).map(({ part }) => ({ case: id, part, ok: true })) }));
  writeFileSync(join(from, 'acceptance-summary.json'), JSON.stringify({summary}));
  const log = join(dir, 'command.log');
  writeFileSync(log, [...CASES.map(id => 'PASS    ' + id), 'service tests: tests 5, pass 5, fail 0',
    `acceptance: ${CASES.length} cases run, ${CASES.length} pass, 0 fail, 0 not run`].join('\n') + '\n');
  writeFileSync(join(from, 'check-isolation.txt'), 'isolation check: all passed\n');
  writeFileSync(join(from, 'deployment-manifest.anvil.json'), '{}');
  for (const n of ['1', '2', '4', '5']) {
    const order = join(from, 'order' + n + '-0x1234');
    mkdirSync(order);
    writeFileSync(join(order, 'AuditBundle.json'), JSON.stringify({records:{mandate:{message:{orderId:n}}}}));
    for (const f of ['settlement.json', 'calldata.json']) writeFileSync(join(order, f), '{}');
    if (n === '1') writeFileSync(join(order, 'order1-beta-resigned-tamper.json'), '{}');
    if (n === '1' || n === '4') {
      const outage = join(from, 'outage', 'order' + n);
      mkdirSync(outage, { recursive: true });
      writeFileSync(join(outage, 'sample.receipt-cache.json'), JSON.stringify({orderId:n}));
      writeFileSync(join(from, 'outage', 'order' + n + '-outage.json'), '[]');
    }
  }
  mkdirSync(join(from, 'rogue-authority'));
  for (const f of ['rogue-authority-bundle.json', 'rogue-authority-settlement.json'])
    writeFileSync(join(from, 'rogue-authority', f), '{}');
  const to = join(dir, 'evidence');
  mkdirSync(to);
  writeFileSync(join(to, 'kept.txt'), 'the evidence before the run\n');
  const contracts = join(dir, 'contracts');
  mkdirSync(contracts);
  return { dir, identity, bin, from, to, contracts, log };
}

function freeze(s: ReturnType<typeof setUp>, sampleExit = '', ci = false) {
  return spawnSync(process.execPath, ['--import', s.identity, script, '--from', s.from, '--to', s.to, '--acceptance-log', s.log], {
    env: { ...process.env, CI: ci ? 'true' : '', PATH: `${s.bin}:${process.env.PATH}`, CONTRACTS_DIR: s.contracts, SAMPLE_EXIT: sampleExit },
    encoding: 'utf8',
  });
}


for (const [name, value] of [['home directory', ['', 'Users', 'fixture'].join('/')],
  ['lowercase home', ['', 'users', 'sample'].join('/')], ['named home', '~' + 'sample'],
  ['root home', ['', 'root', 'sample'].join('/')], ['username', fixtureUsername], ['email', 'fixture' + '@' + 'example.org']]) {
  test('freezing refuses a structured payload containing a ' + name, t => {
    const state = setUp();
    t.after(() => rmSync(state.dir, { recursive: true, force: true }));
    writeFileSync(join(state.from, 'deployment-manifest.anvil.json'), JSON.stringify({ note: value }));
    const result = freeze(state);
    assert.equal(result.status, 1, 'tainted payload was published');
    assert.equal(result.stderr.trim(), 'Error: frozen evidence contains a local identifier');
    assert.deepEqual(readdirSync(state.to), ['kept.txt']);
  });
}

test('hosted evidence checks never use the runner account as an identifier', t => {
  const state = setUp();
  t.after(() => rmSync(state.dir, { recursive: true, force: true }));
  writeFileSync(join(state.from, 'deployment-manifest.anvil.json'), JSON.stringify({ note: fixtureUsername }));
  const result = freeze(state, '', true);
  assert.equal(result.status, 0, 'runner account was treated as a local identifier');
});

test('the two isolated contract runs and captured logs use scrubbed locations', t => {
  const state = setUp();
  t.after(() => rmSync(state.dir, { recursive: true, force: true }));
  const root = resolve(import.meta.dirname, '../../..');
  writeFileSync(join(state.from, 'check-isolation.txt'), root + '/audit\n');
  const result = freeze(state);
  assert.equal(result.status, 0, 'isolated contract capture failed');
  assert.equal(readFileSync(join(state.to, 'forge-test-vv.txt'), 'utf8'), '<HOME>/tool-output\n<REPOSITORY>/replay\n');
  assert.equal(readFileSync(join(state.to, 'check-isolation.txt'), 'utf8'), '<REPOSITORY>/audit\n');
});

for (const [fault, expected] of [
  ['failure', 'forge test -vv exited 7'],
  ['empty', 'forge test -vv printed no results'],
  ['short write', 'the file written differs from its source'],
] as const) {
  test('freezing retains previous evidence after ' + fault, t => {
    const state = setUp();
    t.after(() => rmSync(state.dir, { recursive: true, force: true }));
    if (fault === 'short write') {
      appendFileSync(state.identity, [
        "import fs from 'node:fs';",
        "const copy = fs.copyFileSync;",
        "fs.copyFileSync = (src, dest, ...options) => {",
        "  if (String(dest).endsWith('/deployment-manifest.anvil.json')) fs.writeFileSync(dest, '');",
        "  else copy(src, dest, ...options);",
        "};",
        "syncBuiltinESMExports();",
      ].join('\n'));
    }
    const result = freeze(state, fault);
    assert.equal(result.status, 1, 'incomplete run was published');
    assert.ok(result.stderr.includes(expected), 'expected refusal checkpoint missing');
    assert.deepEqual(readdirSync(state.to), ['kept.txt']);
  });
}
