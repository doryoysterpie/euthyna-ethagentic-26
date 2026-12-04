#!/bin/sh
# Checks the running compose stack:
#   1. the vault store exists and its owner can open it;
#   2. the buyer's user opening /data/vault/vault.sqlite fails in the kernel with EACCES;
#   3. each service runs as its own UID with an empty capability bounding set;
#   4. each container carries only its own key variable names (names are printed, never values);
#   5. no container sets the test clock offset;
#   6. every key in every container belongs to the key set in docker/secrets: each key is compared
#      by its address with docker/secrets/addresses.json, and no key value leaves its container;
#   7. the image holds no private key of its own. Every file holding a PEM private-key header is
#      listed. A block with a key body (64 or more base64 characters) passes only in a file a Debian
#      package installed: those are the public test vectors that package ships (libgnutls30's
#      self-tests), not a service credential. A header with no key body (the node binary's parser
#      strings, npm's XXXX example) passes as header text. Any other key body fails. Links are not
#      followed, so each file is read once. Paths and package names are printed, never a block.
# A check passes only when every command it runs succeeds and prints a non-empty result.
# Run after: pnpm stack:up
set -u

fail=0
pass() { echo "PASS  $1"; }
flunk() { echo "FAIL  $1"; fail=1; }

# capture <command...>: runs the command; OUT holds its output without carriage returns. Fails when
# the command fails or prints nothing.
capture() {
  OUT=""
  raw=$("$@") || return 1
  OUT=$(printf '%s' "$raw" | tr -d '\r')
  [ -n "$OUT" ]
}

OPEN_VAULT="try { require('node:fs').openSync('/data/vault/vault.sqlite', 'r'); console.log('OPENED') } catch (e) { console.log(e.code) }"

if capture docker compose exec -T vault-release node -e "$OPEN_VAULT" && [ "$OUT" = "OPENED" ]; then
  pass "vault-release opens its own store"
else
  flunk "vault-release opening its own store gave: [$OUT]"
fi

if capture docker compose exec -T buyer-agent node -e "$OPEN_VAULT" && [ "$OUT" = "EACCES" ]; then
  pass "buyer-agent opening /data/vault/vault.sqlite fails with EACCES"
else
  flunk "buyer-agent opening /data/vault/vault.sqlite gave: [$OUT] (expected EACCES)"
fi

for pair in vault-release:1001 buyer-agent:1002 provider-alpha:1003 provider-beta:1004; do
  svc="${pair%%:*}"; want="${pair##*:}"
  if capture docker compose exec -T "$svc" id -u && [ "$OUT" = "$want" ]; then
    pass "$svc runs as UID $OUT"
  else
    flunk "$svc runs as UID [$OUT] (expected $want)"
  fi
  if capture docker compose exec -T "$svc" sh -c "grep CapBnd /proc/self/status | tr -s '\t ' ' ' | cut -d' ' -f2" && [ "$OUT" = "0000000000000000" ]; then
    pass "$svc has an empty capability bounding set"
  else
    flunk "$svc CapBnd=[$OUT]"
  fi
done

expect_keys() {
  if capture docker compose exec -T "$1" sh -c "env | cut -d= -f1 | grep _PRIVATE_KEY | sort | tr '\n' ' '"; then
    got=$(printf '%s' "$OUT" | sed 's/ $//')
    [ "$got" = "$2" ] && pass "$1 holds only: $got" || flunk "$1 holds key names [$got] (expected [$2])"
  else
    flunk "$1: listing its key names failed or printed nothing"
  fi
}
expect_keys vault-release "BANK_AUTHORITY_PRIVATE_KEY RELEASE_AUTHORITY_PRIVATE_KEY"
expect_keys buyer-agent "BUYER_AGENT_PRIVATE_KEY"
expect_keys provider-alpha "PROVIDER_SIGNER_PRIVATE_KEY"
expect_keys provider-beta "PROVIDER_SIGNER_PRIVATE_KEY"

for svc in vault-release buyer-agent provider-alpha provider-beta; do
  if capture docker compose exec -T "$svc" sh -c 'env | grep -c "^TEST_CLOCK_OFFSET_SECONDS=" || true' && [ "$OUT" = "0" ]; then
    pass "$svc has no test clock offset"
  else
    flunk "$svc sets TEST_CLOCK_OFFSET_SECONDS, or the check failed: [$OUT]"
  fi
done

EXPECTED='const a = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const want = { "vault-release": [["BANK_AUTHORITY_PRIVATE_KEY", a.bankAuthority], ["RELEASE_AUTHORITY_PRIVATE_KEY", a.releaseAuthority]],
    "buyer-agent": [["BUYER_AGENT_PRIVATE_KEY", a.buyerAgent]],
    "provider-alpha": [["PROVIDER_SIGNER_PRIVATE_KEY", a.providers.alpha.signer]],
    "provider-beta": [["PROVIDER_SIGNER_PRIVATE_KEY", a.providers.beta.signer]] }[process.argv[2]];
  if (want.some(([, v]) => typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v))) process.exit(1);
  console.log(want.map(([k, v]) => `${k}=${v}`).join(" "))'
HELD='import { privateKeyToAddress } from "viem/accounts";
  console.log(Object.keys(process.env).filter((k) => k.endsWith("_PRIVATE_KEY")).sort().map((k) => `${k}=${privateKeyToAddress(process.env[k])}`).join(" "))'
for svc in vault-release buyer-agent provider-alpha provider-beta; do
  if ! capture node -e "$EXPECTED" docker/secrets/addresses.json "$svc"; then
    flunk "$svc: reading the expected addresses from docker/secrets/addresses.json failed or printed nothing"
    continue
  fi
  want=$OUT
  if ! capture docker compose exec -T "$svc" node --input-type=module -e "$HELD"; then
    flunk "$svc: reading the addresses of its keys failed or printed nothing"
    continue
  fi
  [ "$OUT" = "$want" ] && pass "$svc holds the keys in docker/secrets" || flunk "$svc keys belong to [$OUT], not docker/secrets [$want]"
done

PEM_SCAN='import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const skip = new Set(["/proc", "/sys", "/dev", "/data"]);
const block = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----([\s\S]{0,12000}?)-----END \1PRIVATE KEY-----/g;
const out = [];
const walk = (dir) => {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = dir === "/" ? `/${n}` : `${dir}/${n}`;
    if (skip.has(p)) continue;
    let st;
    try { st = lstatSync(p, { throwIfNoEntry: false }); } catch { continue; }
    if (st === undefined) continue;
    if (st.isDirectory()) { walk(p); continue; }
    if (!st.isFile()) continue;
    let text;
    try { text = readFileSync(p).toString("latin1"); } catch { continue; }
    if (!text.includes("PRIVATE KEY-----")) continue;
    const bodies = [...text.matchAll(block)].filter((m) => /[A-Za-z0-9+\/=]{64,}/.test(m[2].replace(/\\n|\s/g, ""))).length;
    let pkg = "";
    try { pkg = execFileSync("dpkg", ["-S", p], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(":")[0]; } catch {}
    out.push([p, bodies, pkg]);
  }
};
walk("/");
for (const [p, bodies, pkg] of out) {
  if (bodies === 0) console.log(`HEADER ${p}`);
  else if (pkg !== "") console.log(`VECTOR ${p} ${bodies} ${pkg}`);
  else console.log(`KEY ${p} ${bodies}`);
}'
if capture docker compose exec -T vault-release node --input-type=module -e "$PEM_SCAN"; then
  pems=$OUT
  echo "$pems" | while read -r kind path n pkg; do
    case "$kind" in
      HEADER) pass "image: $path holds PEM private-key header text with no key body" ;;
      VECTOR) pass "image: $path holds $n PEM key blocks installed by Debian package $pkg: public library test vectors, not a service credential" ;;
    esac
  done
  keys=$(echo "$pems" | grep '^KEY ' || true)
  if [ -z "$keys" ]; then
    pass "image: no PEM private key outside a Debian package"
  else
    echo "$keys" | while read -r kind path n; do echo "FAIL  image: $path holds $n PEM private key blocks outside any package"; done
    fail=1
  fi
else
  flunk "image: the PEM scan failed or printed nothing"
fi

[ "$fail" -eq 0 ] && echo "isolation check: all passed" || echo "isolation check: FAILED"
exit "$fail"
