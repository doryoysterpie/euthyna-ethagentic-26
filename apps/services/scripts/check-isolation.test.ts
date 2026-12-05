// docker/check-isolation.sh against a stub docker command: each check passes only when every
// command it runs succeeds and prints a non-empty result. The stub answers each container command
// from files in its own directory; a command can be made to fail or to print nothing. The
// expected addresses come from docker/secrets/addresses.json in a fixture directory.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const SERVICES = ['vault-release', 'buyer-agent', 'provider-alpha', 'provider-beta'] as const;
type Service = (typeof SERVICES)[number];
const UID: Record<Service, string> = { 'vault-release': '1001', 'buyer-agent': '1002', 'provider-alpha': '1003', 'provider-beta': '1004' };
const NAMES: Record<Service, string[]> = {
  'vault-release': ['BANK_AUTHORITY_PRIVATE_KEY', 'RELEASE_AUTHORITY_PRIVATE_KEY'],
  'buyer-agent': ['BUYER_AGENT_PRIVATE_KEY'],
  'provider-alpha': ['PROVIDER_SIGNER_PRIVATE_KEY'],
  'provider-beta': ['PROVIDER_SIGNER_PRIVATE_KEY'],
};
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const ADDRESSES = {
  bankAuthority: addr(1),
  releaseAuthority: addr(2),
  buyerAgent: addr(3),
  providers: { alpha: { signer: addr(4), payout: addr(6) }, beta: { signer: addr(5), payout: addr(7) } },
};
/** The image scan's answer: header text in the node binary, and package test vectors. */
const PEM_LINES = ['HEADER /usr/local/bin/node', 'VECTOR /usr/lib/libgnutls.so.30 10 libgnutls30'];
const HELD: Record<Service, string> = {
  'vault-release': `BANK_AUTHORITY_PRIVATE_KEY=${addr(1)} RELEASE_AUTHORITY_PRIVATE_KEY=${addr(2)}`,
  'buyer-agent': `BUYER_AGENT_PRIVATE_KEY=${addr(3)}`,
  'provider-alpha': `PROVIDER_SIGNER_PRIVATE_KEY=${addr(4)}`,
  'provider-beta': `PROVIDER_SIGNER_PRIVATE_KEY=${addr(5)}`,
};

// The stub reads command output and status from files in the fixture. The running vault-release
// container was created from fixture-image; the service's tag now names another image, which the
// stub refuses to run.
const STUB = `#!/bin/sh
if [ "$*" = "compose ps -q vault-release" ]; then
  cat "$STUB_DIR/container-id"
  exit "$(cat "$STUB_DIR/container-status")"
elif [ "$*" = "inspect --format {{.Image}} fixture-container" ]; then
  cat "$STUB_DIR/image-id"
  exit "$(cat "$STUB_DIR/image-status")"
elif [ "$*" = "compose images -q vault-release" ]; then
  echo retagged-image
elif [ "$1" = run ]; then
  touch "$STUB_DIR/scan-started"
  printf '%s' "$7" > "$STUB_DIR/scan-image"
  [ "$2 $3 $4 $5 $6 $7" = "--rm --network none --user 0:0 fixture-image" ] || exit 2
  image_scan=yes
  svc=vault-release; shift 7
else
  [ "$1 $2 $3" = "compose exec -T" ] || exit 2
  svc=$4; shift 4
fi
case "$*" in
  *openSync*) kind=open ;;
  "id -u") kind=uid ;;
  *readdirSync*run/secrets*) kind=mount ;;
  *DEPLOYER*RELAYER*) kind=relayer ;;
  *CapBnd*) kind=cap ;;
  *privateKeyToAddress*) kind=held ;;
  *"PRIVATE KEY-----"*) [ "$image_scan" = yes ] || exit 2; kind=pem ;;
  *TEST_CLOCK_OFFSET_SECONDS*) kind=clock ;;
  *_PRIVATE_KEY*sort*) kind=names ;;
  *) exit 2 ;;
esac
if [ -f "$STUB_DIR/$svc.$kind.real" ]; then
  export PATH="$STUB_DIR/container-bin:$PATH"
  if [ "$1" = node ]; then
    export NODE_OPTIONS="--require=$STUB_DIR/fault.cjs"
  fi
  if [ "$kind" = pem ]; then exec "$@" "$STUB_DIR/image"; fi
  exec "$@"
fi
f="$STUB_DIR/$svc.$kind"
[ -f "$f.out" ] && printf '%s\\r\\n' "$(cat "$f.out")"
exit "$(cat "$f.status" 2>/dev/null || echo 0)"
`;

type Kind = 'open' | 'uid' | 'cap' | 'names' | 'held' | 'clock' | 'pem' | 'mount' | 'relayer';
interface Fault {
  readonly service: Service;
  readonly kind: Kind;
  readonly fault: 'fails' | 'prints nothing' | 'fails after printing its usual answer';
}

function fixture(): { root: string; stub: string } {
  const root = mkdtempSync(join(tmpdir(), 'isolation-'));
  const stub = join(root, 'stub');
  mkdirSync(stub);
  writeFileSync(join(stub, 'container-id'), 'fixture-container');
  writeFileSync(join(stub, 'container-status'), '0');
  writeFileSync(join(stub, 'image-id'), 'fixture-image');
  writeFileSync(join(stub, 'image-status'), '0');
  writeFileSync(join(stub, 'docker'), STUB);
  chmodSync(join(stub, 'docker'), 0o755);
  for (const s of SERVICES) {
    writeFileSync(join(stub, `${s}.open.out`), s === 'vault-release' ? 'OPENED' : 'EACCES');
    for (const kind of ['mount', 'relayer']) writeFileSync(join(stub, `${s}.${kind}.out`), 'clear');
    writeFileSync(join(stub, `${s}.uid.out`), UID[s]);
    writeFileSync(join(stub, `${s}.cap.out`), '0000000000000000');
    writeFileSync(join(stub, `${s}.names.out`), `${NAMES[s].join(' ')}`);
    writeFileSync(join(stub, `${s}.held.out`), HELD[s]);
    writeFileSync(join(stub, `${s}.clock.out`), 'UNSET');
  }
  writeFileSync(join(stub, 'vault-release.pem.out'), PEM_LINES.join('\n'));
  mkdirSync(join(root, 'docker', 'secrets'), { recursive: true });
  writeFileSync(join(root, 'docker', 'secrets', 'addresses.json'), JSON.stringify(ADDRESSES));
  return { root, stub };
}
function apply(stub: string, f: Fault): void {
  const base = join(stub, `${f.service}.${f.kind}`);
  if (f.fault !== 'fails after printing its usual answer') rmSync(`${base}.out`);
  if (f.fault !== 'prints nothing') writeFileSync(`${base}.status`, '1');
}
function runChecker(root: string, stub: string) {
  const r = spawnSync('sh', [join(repoRoot, 'docker', 'check-isolation.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, STUB_DIR: stub },
  });
  const exposed = (r.stdout + r.stderr).match(/[a-fA-F0-9]{64}/g)?.length ?? 0;
  assert.equal(exposed, 0, '64-hex runs in checker output');
  assert.equal(r.stderr, '', 'checker stderr must be empty');
  return { status: r.status, lines: r.stdout.trim().split('\n') };
}
function check(root: string, stub: string) {
  const { status, lines } = runChecker(root, stub);
  return { status, pass: lines.filter((l) => l.startsWith('PASS')).length, fail: lines.filter((l) => l.startsWith('FAIL')), last: lines.at(-1) };
}

const withFixture = (body: (root: string, stub: string) => void) => () => {
  const { root, stub } = fixture();
  try {
    body(root, stub);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test(
  'every command succeeds with the expected answer: exit 0, 33 PASS lines, no FAIL line',
  withFixture((root, stub) => {
    assert.deepEqual(check(root, stub), { status: 0, pass: 33, fail: [], last: 'isolation check: all passed' });
  }),
);

const FAULTS: Array<[Fault, RegExp]> = [];
for (const fault of ['fails', 'prints nothing', 'fails after printing its usual answer'] as const) {
  FAULTS.push(
    [{ service: 'vault-release', kind: 'open', fault }, /^FAIL {2}vault-release opening its own store/],
    [{ service: 'buyer-agent', kind: 'open', fault }, /^FAIL {2}buyer-agent opening \/data\/vault\/vault\.sqlite/],
    [{ service: 'provider-alpha', kind: 'uid', fault }, /^FAIL {2}provider-alpha runs as UID/],
    [{ service: 'provider-beta', kind: 'cap', fault }, /^FAIL {2}provider-beta capability bounding set/],
    [{ service: 'buyer-agent', kind: 'names', fault }, /^FAIL {2}buyer-agent: listing its key names failed or printed nothing$/],
    [{ service: 'provider-beta', kind: 'held', fault }, /^FAIL {2}provider-beta: reading the addresses of its keys failed or printed nothing$/],
    [{ service: 'provider-alpha', kind: 'clock', fault }, /^FAIL {2}provider-alpha sets TEST_CLOCK_OFFSET_SECONDS, or the check failed/],
    [{ service: 'buyer-agent', kind: 'mount', fault }, /^FAIL {2}buyer-agent mounted secret check failed$/],
    [{ service: 'provider-beta', kind: 'relayer', fault }, /^FAIL {2}provider-beta deployer or relayer key check failed$/],
    [{ service: 'vault-release', kind: 'pem', fault }, /^FAIL {2}image: the PEM scan failed or printed nothing$/],
  );
}
for (const [f, line] of FAULTS) {
  test(
    `${f.service}'s ${f.kind} command ${f.fault}: exit 1 with exactly that check failing and no PASS line for it`,
    withFixture((root, stub) => {
      apply(stub, f);
      const r = check(root, stub);
      assert.equal(r.status, 1);
      assert.equal(r.fail.length, 1, r.fail.join('\n'));
      assert.match(r.fail[0]!, line);
      assert.equal(r.pass, f.kind === 'pem' ? 30 : 32, 'PASS lines');
      assert.equal(r.last, 'isolation check: FAILED');
    }),
  );
}

test(
  'docker/secrets/addresses.json missing: exit 1, each service fails reading its expected addresses',
  withFixture((root, stub) => {
    rmSync(join(root, 'docker', 'secrets', 'addresses.json'));
    const r = check(root, stub);
    assert.equal(r.status, 1);
    assert.deepEqual(r.fail, SERVICES.map((s) => `FAIL  ${s}: reading the expected addresses from docker/secrets/addresses.json failed or printed nothing`));
  }),
);

test(
  'the expected addresses and the held addresses both unavailable: exit 1, not an equal pair of empty results',
  withFixture((root, stub) => {
    writeFileSync(join(root, 'docker', 'secrets', 'addresses.json'), '{}');
    for (const s of SERVICES) apply(stub, { service: s, kind: 'held', fault: 'prints nothing' });
    const r = check(root, stub);
    assert.equal(r.status, 1);
    assert.equal(r.fail.length, 4, r.fail.join('\n'));
    assert.equal(r.pass, 29);
  }),
);

test(
  'a container holding another address: exit 1 naming that service',
  withFixture((root, stub) => {
    writeFileSync(join(stub, 'provider-alpha.held.out'), `PROVIDER_SIGNER_PRIVATE_KEY=${addr(9)}`);
    const r = check(root, stub);
    assert.equal(r.status, 1);
    assert.equal(r.fail.length, 1);
    assert.match(r.fail[0]!, /^FAIL {2}provider-alpha key addresses differ/);
  }),
);

test('malformed public manifest produces four fixed failures and clean output', withFixture((root, stub) => {
  writeFileSync(join(root, 'docker', 'secrets', 'addresses.json'), 'x'.repeat(2) + 'd'.repeat(64));
  const result = check(root, stub);
  assert.equal(result.status, 1);
  assert.deepEqual(result.fail, SERVICES.map((s) => `FAIL  ${s}: reading the expected addresses from docker/secrets/addresses.json failed or printed nothing`));
}));

for (const [kind, upstream, answer] of [
  ['cap', 'grep', 'CapBnd: 0000000000000000'],
  ['names', 'env', 'PROVIDER_SIGNER_PRIVATE_KEY=test'],
] as const) {
  test(`the real ${kind} command reporting an answer before exit 7 fails isolation`, withFixture((root, stub) => {
    writeFileSync(join(stub, 'provider-beta.' + kind + '.real'), '');
    mkdirSync(join(stub, 'container-bin'));
    writeFileSync(join(stub, 'container-bin', upstream), `#!/bin/sh\nprintf '%s\\n' '${answer}'\nexit 7\n`, {mode: 0o755});
    const expected = kind === 'cap' ? '0000000000000000' : 'PROVIDER_SIGNER_PRIVATE_KEY';
    writeFileSync(join(stub, 'fault.cjs'), `process.on('exit', () => {process.exitCode = 7}); process.stdout.write(${JSON.stringify(expected)} + '\\n'); process.exit(7);`);
    const result = check(root, stub);
    assert.equal(result.status, 1);
    assert.equal(result.fail.length, 1);
    assert.match(result.fail[0]!, /provider-beta/);
  }));
}

test('the real clock command failing in the container after printing an unset answer: exit 1 naming that service', withFixture((root, stub) => {
  writeFileSync(join(stub, 'provider-beta.clock.real'), '');
  mkdirSync(join(stub, 'container-bin'));
  writeFileSync(join(stub, 'container-bin', 'env'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  writeFileSync(join(stub, 'fault.cjs'), `process.stdout.write('UNSET\\n'); process.exit(7);`);
  const result = check(root, stub);
  assert.equal(result.status, 1);
  assert.deepEqual(result.fail, ['FAIL  provider-beta sets TEST_CLOCK_OFFSET_SECONDS, or the check failed']);
}));

test('a clock answer other than the expected one is not printed', withFixture((root, stub) => {
  writeFileSync(join(stub, 'buyer-agent.clock.out'), 'isolationclockmarker');
  const { status, lines } = runChecker(root, stub);
  assert.equal(status, 1);
  assert.ok(!lines.join('\n').includes('isolationclockmarker'), 'the raw answer was printed');
}));

test(
  'a container that sets the test clock offset: exit 1 naming that service',
  withFixture((root, stub) => {
    writeFileSync(join(stub, 'buyer-agent.clock.out'), 'SET');
    const r = check(root, stub);
    assert.equal(r.status, 1);
    assert.deepEqual(r.fail, ['FAIL  buyer-agent sets TEST_CLOCK_OFFSET_SECONDS, or the check failed']);
  }),
);

test(
  'a PEM key body in a file no package installed: exit 1 naming the file, and no PASS line for the image key check',
  withFixture((root, stub) => {
    writeFileSync(join(stub, 'vault-release.pem.out'), [...PEM_LINES, 'KEY /app/planted.pem 1'].join('\n'));
    const r = check(root, stub);
    assert.equal(r.status, 1);
    assert.deepEqual(r.fail, ['FAIL  image: /app/planted.pem holds 1 PEM private key blocks outside any package']);
    assert.equal(r.pass, 32);
  }),
);

for (const kind of ['file', 'directory', 'metadata'] as const) {
  test(`the PEM scan fails and names an unreadable ${kind}`, withFixture((root, stub) => {
    const image = join(stub, 'image');
    const names = { file: 'private material', directory: 'locked\nfolder', metadata: 'private ' + 'a'.repeat(64) + ' 0x' + 'b'.repeat(64) };
    const displayed = { file: 'private material', directory: 'locked\\nfolder', metadata: 'private [redacted] [redacted]' };
    const path = join(image, names[kind]);
    mkdirSync(image);
    for (const dir of [root, stub, image]) chmodSync(dir, 0o755);
    const pemLabel = 'PRIVATE KEY';
    const header = `-----BEGIN ${pemLabel}-----`;
    writeFileSync(join(image, 'header'), header);
    chmodSync(join(image, 'header'), 0o644);
    if (kind === 'directory') mkdirSync(path);
    else writeFileSync(path, [header, 'A'.repeat(80), `-----END ${pemLabel}-----`].join('\n'));
    chmodSync(path, 0);
    writeFileSync(join(stub, 'vault-release.pem.real'), '');
    writeFileSync(join(stub, 'fault.cjs'), `
      if (process.getuid() === 0) {
        process.setgroups([]);
        process.setgid(65534);
        process.setuid(65534);
      }
      if (${kind === 'metadata'}) {
        const fs = require('node:fs');
        const stat = fs.lstatSync;
        fs.lstatSync = (name, ...args) => {
          if (name === ${JSON.stringify(path)}) throw Error('fixture metadata unavailable');
          return stat(name, ...args);
        };
        require('node:module').syncBuiltinESMExports();
      }`);
    try {
      const result = check(root, stub);
      assert.equal(result.status, 1, 'an incomplete PEM scan must fail');
      assert.deepEqual(result.fail, [`FAIL  image: cannot inspect ${join(image, displayed[kind])}`]);
      assert.equal(result.pass, 23 + 2 * SERVICES.length, 'only the readable header and the container checks pass');
    } finally {
      chmodSync(path, 0o700);
    }
  }));
}

test('the disposable image scan covers restricted system paths and names an unreadable file', withFixture((root, stub) => {
  const image = join(stub, 'image');
  for (const name of ['root', 'etc', 'var/lib/apt/lists/partial'])
    mkdirSync(join(image, name), { recursive: true, mode: 0o700 });
  const shadow = join(image, 'etc/shadow');
  writeFileSync(shadow, 'fixture', { mode: 0o600 });
  writeFileSync(join(image, 'root/header'), '-----BEGIN PRIVATE KEY-----', { mode: 0o600 });
  writeFileSync(join(stub, 'vault-release.pem.real'), '');
  const fault = join(stub, 'fault.cjs');
  writeFileSync(fault, '');
  const clean = check(root, stub);
  assert.equal(clean.last, 'isolation check: all passed');
  assert.equal(clean.status, 0);
  assert.ok(existsSync(join(stub, 'scan-started')), 'the image scan must run');
  writeFileSync(fault, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (path === ${JSON.stringify(shadow)}) throw Object.assign(Error(), { code: 'EACCES' });
      return read(path, ...args);
    };
    require('node:module').syncBuiltinESMExports();`);
  const unreadable = check(root, stub);
  assert.equal(unreadable.status, 1);
  assert.deepEqual(unreadable.fail, ['FAIL  image: cannot inspect ' + shadow]);
}));

test('the scan runs on the image the running vault-release container was created from, while the service tag names another image', withFixture((root, stub) => {
  assert.equal(check(root, stub).status, 0);
  assert.equal(readFileSync(join(stub, 'scan-image'), 'utf8'), 'fixture-image');
}));

for (const lookup of ['container', 'image'] as const) {
  for (const failure of ['nonzero', 'empty']) {
    test(`a ${failure} ${lookup} lookup fails before the scan starts`, withFixture((root, stub) => {
      writeFileSync(join(stub, failure === 'empty' ? `${lookup}-id` : `${lookup}-status`), failure === 'empty' ? '' : '7');
      const result = check(root, stub);
      assert.equal(result.status, 1);
      assert.deepEqual(result.fail, ['FAIL  image: the PEM scan failed or printed nothing']);
      assert.equal(existsSync(join(stub, 'scan-started')), false);
    }));
  }
}

function stackInstructions(): string {
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const section = readme.split(/^### Running the stack$/m)[1]?.split(/^#{1,3} /m)[0];
  assert.ok(section, 'README must contain the running stack instructions');
  return section;
}

const DEPLOYMENT_MARK = 'deployment-directory-named-in-readme';

test('README service files match the resolved compose services', () => {
  const files = stackInstructions().match(/Compose loads (.+?) into each service’s environment\. ([^\n]+)/);
  assert.ok(files, 'README must describe the service environment files and mounts');
  const templates = files[1]!.split(/,? and |, /).map(path => path.replace(/^`(.+)`$/, '$1'));
  const mounts = Array.from(files[2]!.matchAll(/`([^`]+)` (read-only|read-write) at `([^`]+)`/g),
    ([, source, mode, target]) => ({ source, target, readOnly: mode === 'read-only' }));
  assert.ok(mounts.length && [...files[2]!.matchAll(/`[^`]+`/g)].length === mounts.length * 2,
    'README must describe each mount source, access mode and target');
  const compose = spawnSync('docker', ['compose', '-f', 'docker-compose.yml', 'config',
    '--no-env-resolution', '--no-path-resolution', '--format', 'json'],
    // The README names the deployment directory by its variable; Compose renders it with a marker in its place.
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, EUTHYNA_DEPLOYMENT_DIR: DEPLOYMENT_MARK } });
  assert.ok(compose.status === 0 && compose.stdout.trim(), 'could not read the resolved Compose file set');
  type ServiceFiles = {
    env_file?: { path: string }[];
    volumes?: { type: string; source: string; target: string; read_only?: boolean }[];
  };
  const services: Record<string, ServiceFiles> = JSON.parse(compose.stdout).services;
  const running = Object.entries(services).filter(([name]) => name !== 'data-init');
  assert.ok(running.length, 'Compose must define running services');
  for (const [name, service] of running) {
    const fromReadme = templates.map(file => file.replace('<service>', name).replace('$EUTHYNA_DEPLOYMENT_DIR', DEPLOYMENT_MARK));
    const fromCompose = (service.env_file ?? []).map(file => file.path.replace(/^\.\//, ''));
    assert.ok(fromCompose.length && isDeepStrictEqual(fromReadme, fromCompose),
      'README service environment files differ from Compose');
    const binds = (service.volumes ?? []).filter(volume => volume.type === 'bind').map(volume => ({
      source: volume.source.replace(/^\.\//, ''), target: volume.target, readOnly: volume.read_only === true,
    }));
    assert.ok(isDeepStrictEqual(mounts, binds), 'README service file mount differs from Compose');
  }
});

test('README isolation steps match the running checker in order', withFixture((root, stub) => {
  const intro = stackInstructions().split('`pnpm check:isolation` checks the running stack in this order:')[1];
  assert.ok(intro, 'README must introduce the ordered isolation steps');
  const documented = [...intro.matchAll(/^(\d+)\. (.+)$/gm)];
  const phases = [
    { text: /vault opens its store.*buyer receives `EACCES`/, output: /opens its own store|opening .* fails with EACCES/, count: 2 },
    { text: /assigned UID.*empty capability bounding set/, output: /runs as UID|empty capability bounding set/, count: SERVICES.length * 2 },
    { text: /expected private-key variable names/, output: /holds only:/, count: SERVICES.length },
    { text: /unset `TEST_CLOCK_OFFSET_SECONDS`/, output: /has no test clock offset/, count: SERVICES.length },
    { text: /addresses derived.*match `docker\/secrets\/addresses\.json`/, output: /holds the keys in docker\/secrets/, count: SERVICES.length },
    { text: /disposable container runs as root.*networking disabled.*scans regular files.*PEM private-key blocks/, output: /^PASS  image:/, count: PEM_LINES.length + 1 },
    { text: /no mounted secret file.*no deployer or relayer key/, output: /has no mounted secret file|holds no deployer or relayer key/, count: 2 * SERVICES.length },
  ];
  assert.equal(documented.length, phases.length, 'README isolation step count differs from the checker');
  const { status, lines } = runChecker(root, stub);
  assert.ok(status === 0 && lines.pop() === 'isolation check: all passed', 'the isolation checker must reach its success summary');
  for (const [index, phase] of phases.entries()) {
    const [, number, description] = documented[index]!;
    assert.ok(Number(number) === index + 1 && phase.text.test(description!), 'README isolation steps differ from the checker order');
    const group = lines.splice(0, phase.count);
    assert.ok(group.length === phase.count && group.every(line => phase.output.test(line)), 'executed checks differ from the README isolation steps');
  }
  assert.equal(lines.length, 0, 'README must describe every executed isolation check');
}));
