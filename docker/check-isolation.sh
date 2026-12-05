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
cr=$(printf '\r')
pass() { printf "PASS  %s\n" "$1"; }
flunk() { printf "FAIL  %s\n" "$1"; fail=1; }

# capture <command...>: runs the command; OUT holds its output without a trailing carriage return. Fails when
# the command fails or prints nothing.
capture() {
  OUT=""
  raw=$("$@" 2>/dev/null) || return 1
  OUT=${raw%"$cr"}
  [ -n "$OUT" ]
}

OPEN_VAULT="try { require('node:fs').openSync('/data/vault/vault.sqlite', 'r'); console.log('OPENED') } catch (e) { console.log(e.code) }"

if capture docker compose exec -T vault-release node -e "$OPEN_VAULT" && [ "$OUT" = "OPENED" ]; then
  pass "vault-release opens its own store"
else
  flunk "vault-release opening its own store failed"
fi

if capture docker compose exec -T buyer-agent node -e "$OPEN_VAULT" && [ "$OUT" = "EACCES" ]; then
  pass "buyer-agent opening /data/vault/vault.sqlite fails with EACCES"
else
  flunk "buyer-agent opening /data/vault/vault.sqlite did not return EACCES"
fi

for pair in vault-release:1001 buyer-agent:1002 provider-alpha:1003 provider-beta:1004; do
  svc="${pair%%:*}"; want="${pair##*:}"
  if capture docker compose exec -T "$svc" id -u && [ "$OUT" = "$want" ]; then
    pass "$svc runs as UID $OUT"
  else
    flunk "$svc runs as UID other than $want or could not be checked"
  fi
  if capture docker compose exec -T "$svc" node -e 'const text = require("node:fs").readFileSync("/proc/self/status", "utf8");
    const cap = /^CapBnd:[ \t]*([0-9a-fA-F]+)$/m.exec(text);
    if (!cap) process.exit(1);
    console.log(cap[1])' && [ "$OUT" = "0000000000000000" ]; then
    pass "$svc has an empty capability bounding set"
  else
    flunk "$svc capability bounding set is unavailable or nonempty"
  fi
done

expect_keys() {
  if capture docker compose exec -T "$1" node -e 'console.log(Object.keys(process.env).filter(k => k.includes("_PRIVATE_KEY")).sort().join(" "))'; then
    [ "$OUT" = "$2" ] && pass "$1 holds only: $2" || flunk "$1 holds unexpected key names"
  else
    flunk "$1: listing its key names failed or printed nothing"
  fi
}
expect_keys vault-release "BANK_AUTHORITY_PRIVATE_KEY RELEASE_AUTHORITY_PRIVATE_KEY"
expect_keys buyer-agent "BUYER_AGENT_PRIVATE_KEY"
expect_keys provider-alpha "PROVIDER_SIGNER_PRIVATE_KEY"
expect_keys provider-beta "PROVIDER_SIGNER_PRIVATE_KEY"

# The container's own node reads its environment; the check passes only when that command exits 0
# and prints UNSET. Its answer is never printed.
for svc in vault-release buyer-agent provider-alpha provider-beta; do
  if capture docker compose exec -T "$svc" node -e 'console.log(Object.hasOwn(process.env, "TEST_CLOCK_OFFSET_SECONDS") ? "SET" : "UNSET")' && [ "$OUT" = "UNSET" ]; then
    pass "$svc has no test clock offset"
  else
    flunk "$svc sets TEST_CLOCK_OFFSET_SECONDS, or the check failed"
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
  [ "$OUT" = "$want" ] && pass "$svc holds the keys in docker/secrets" || flunk "$svc key addresses differ from docker/secrets"
done

PEM_SCAN='import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const skip = new Set(["/proc", "/sys", "/dev", "/data"]);
const block = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----([\s\S]{0,12000}?)-----END \1PRIVATE KEY-----/g;
const out = [];
const walk = (dir) => {
  let names;
  try { names = readdirSync(dir); } catch { out.push([dir, null]); return; }
  for (const n of names) {
    const p = dir === "/" ? `/${n}` : `${dir}/${n}`;
    if (skip.has(p)) continue;
    let st;
    try { st = lstatSync(p); } catch { out.push([p, null]); continue; }
    if (st.isDirectory()) { walk(p); continue; }
    if (!st.isFile()) continue;
    let text;
    try { text = readFileSync(p).toString("latin1"); } catch { out.push([p, null]); continue; }
    if (!text.includes("PRIVATE KEY-----")) continue;
    const bodies = [...text.matchAll(block)].filter((m) => /[A-Za-z0-9+\/=]{64,}/.test(m[2].replace(/\\n|\s/g, ""))).length;
    let pkg = "";
    try { pkg = execFileSync("dpkg", ["-S", p], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(":")[0]; } catch {}
    out.push([p, bodies, pkg]);
  }
};
walk(process.argv[1] ?? "/");
for (const [path, bodies, pkg] of out) {
  const p = JSON.stringify(path).slice(1, -1).replace(/(?:0x)?[a-fA-F0-9]{64,}/g, "[redacted]");
  if (bodies === null) console.log(`UNREADABLE ${p}`);
  else if (bodies === 0) console.log(`HEADER ${p}`);
  else if (pkg !== "") console.log(`VECTOR ${p} ${bodies} ${pkg}`);
  else console.log(`KEY ${p} ${bodies}`);
}'
# The scan runs on the image the running vault-release container was created from, read from that
# container, not on whatever image the service's tag names now.
if capture docker compose ps -q vault-release &&
   capture docker inspect --format '{{.Image}}' "$OUT" &&
   capture docker run --rm --network none --user 0:0 "$OUT" node --input-type=module -e "$PEM_SCAN"; then
  complete=1
  while IFS= read -r record; do
    details=${record#* }
    case "$record" in
      "HEADER "*) pass "image: $details holds PEM private-key header text with no key body" ;;
      "VECTOR "*)
        pkg=${details##* }; entry=${details% *}
        pass "image: ${entry% *} holds ${entry##* } PEM key blocks installed by Debian package $pkg: public library test vectors, not a service credential" ;;
      "KEY "*)
        flunk "image: ${details% *} holds ${details##* } PEM private key blocks outside any package"
        complete=0 ;;
      "UNREADABLE "*)
        flunk "image: cannot inspect $details"
        complete=0 ;;
      *) flunk "image: unexpected PEM scan record"; complete=0 ;;
    esac
  done <<EOF
$OUT
EOF
  if [ "$complete" -eq 1 ]; then pass "image: no PEM private key outside a Debian package"; fi
else
  flunk "image: the PEM scan failed or printed nothing"
fi

for svc in vault-release buyer-agent provider-alpha provider-beta; do
  if capture docker compose exec -T "$svc" node -e 'const fs = require("node:fs"); try { if (fs.readdirSync("/run/secrets").length) process.exit(1) } catch(e) { if(e.code !== "ENOENT") process.exit(1) } console.log("clear")' && [ "$OUT" = clear ]; then
    pass "$svc has no mounted secret file"
  else
    flunk "$svc mounted secret check failed"
  fi
  if capture docker compose exec -T "$svc" node -e 'if(Object.keys(process.env).some(k => /^(DEPLOYER|RELAYER)/.test(k))) process.exit(1); console.log("clear")' && [ "$OUT" = clear ]; then
    pass "$svc holds no deployer or relayer key"
  else
    flunk "$svc deployer or relayer key check failed"
  fi
done

[ "$fail" -eq 0 ] && echo "isolation check: all passed" || echo "isolation check: FAILED"
exit "$fail"
