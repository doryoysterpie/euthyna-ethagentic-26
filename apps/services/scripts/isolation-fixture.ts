import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
export const SERVICES = ['vault-release', 'buyer-agent', 'provider-alpha', 'provider-beta'] as const;
type Service = (typeof SERVICES)[number];
export const UID: Record<Service, string> = { 'vault-release': '1001', 'buyer-agent': '1002', 'provider-alpha': '1003', 'provider-beta': '1004' };
const NAMES: Record<Service, string[]> = {
  'vault-release': ['BANK_AUTHORITY_PRIVATE_KEY', 'RELEASE_AUTHORITY_PRIVATE_KEY'],
  'buyer-agent': ['BUYER_AGENT_PRIVATE_KEY'],
  'provider-alpha': ['PROVIDER_SIGNER_PRIVATE_KEY'],
  'provider-beta': ['PROVIDER_SIGNER_PRIVATE_KEY'],
};
export const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const ADDRESSES = {
  bankAuthority: addr(1),
  releaseAuthority: addr(2),
  buyerAgent: addr(3),
  providers: { alpha: { signer: addr(4), payout: addr(6) }, beta: { signer: addr(5), payout: addr(7) } },
};
/** The image scan's answer: header text in the node binary, and package test vectors. */
export const PEM_LINES = ['HEADER /usr/local/bin/node', 'VECTOR /usr/lib/libgnutls.so.30 10 libgnutls30'];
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
export interface Fault {
  readonly service: Service;
  readonly kind: Kind;
  readonly fault: 'fails' | 'prints nothing' | 'fails after printing its usual answer';
}

export function fixture(): { root: string; stub: string } {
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
export function apply(stub: string, f: Fault): void {
  const base = join(stub, `${f.service}.${f.kind}`);
  if (f.fault !== 'fails after printing its usual answer') rmSync(`${base}.out`);
  if (f.fault !== 'prints nothing') writeFileSync(`${base}.status`, '1');
}
export function runChecker(root: string, stub: string) {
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
export function check(root: string, stub: string) {
  const { status, lines } = runChecker(root, stub);
  return { status, pass: lines.filter((l) => l.startsWith('PASS')).length, fail: lines.filter((l) => l.startsWith('FAIL')), last: lines.at(-1) };
}

export const withFixture = (body: (root: string, stub: string) => void) => () => {
  const { root, stub } = fixture();
  try {
    body(root, stub);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
