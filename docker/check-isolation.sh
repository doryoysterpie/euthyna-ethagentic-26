#!/bin/sh
# Checks the running compose stack:
#   1. the vault store exists and its owner can open it (so the denial below is not vacuous);
#   2. the buyer's user opening /data/vault/vault.sqlite fails in the kernel with EACCES;
#   3. each service runs as its own UID with an empty capability bounding set;
#   4. each container carries only its own key variable names (names are printed, never values).
#   5. no container sets the test clock offset;
#   6. no container has a mounted secret file or a deployer or relayer key variable.
# Run after: docker compose up -d --wait
set -u

fail=0
pass() { echo "PASS  $1"; }
flunk() { echo "FAIL  $1"; fail=1; }

OPEN_VAULT="try { require('node:fs').openSync('/data/vault/vault.sqlite', 'r'); console.log('OPENED') } catch (e) { console.log(e.code) }"

owner=$(docker compose exec -T vault-release node -e "$OPEN_VAULT" | tr -d '\r')
[ "$owner" = "OPENED" ] && pass "vault-release opens its own store" || flunk "vault-release opening its own store gave: $owner"

buyer=$(docker compose exec -T buyer-agent node -e "$OPEN_VAULT" | tr -d '\r')
[ "$buyer" = "EACCES" ] && pass "buyer-agent opening /data/vault/vault.sqlite fails with EACCES" \
  || flunk "buyer-agent opening /data/vault/vault.sqlite gave: $buyer (expected EACCES)"

for pair in vault-release:1001 buyer-agent:1002 provider-alpha:1003 provider-beta:1004; do
  svc="${pair%%:*}"; want="${pair##*:}"
  got=$(docker compose exec -T "$svc" id -u | tr -d '\r')
  caps=$(docker compose exec -T "$svc" sh -c "grep CapBnd /proc/self/status | tr -s '\t ' ' ' | cut -d' ' -f2" | tr -d '\r')
  [ "$got" = "$want" ] && pass "$svc runs as UID $got" || flunk "$svc runs as UID $got (expected $want)"
  [ "$caps" = "0000000000000000" ] && pass "$svc has an empty capability bounding set" || flunk "$svc CapBnd=$caps"
done

key_names() {
  docker compose exec -T "$1" sh -c "env | cut -d= -f1 | grep _PRIVATE_KEY | sort | tr '\n' ' '" | tr -d '\r' | sed 's/ $//'
}
expect_keys() {
  got=$(key_names "$1")
  [ "$got" = "$2" ] && pass "$1 holds only: $got" || flunk "$1 holds key names [$got] (expected [$2])"
}
expect_keys vault-release "BANK_AUTHORITY_PRIVATE_KEY RELEASE_AUTHORITY_PRIVATE_KEY"
expect_keys buyer-agent "BUYER_AGENT_PRIVATE_KEY"
expect_keys provider-alpha "PROVIDER_SIGNER_PRIVATE_KEY"
expect_keys provider-beta "PROVIDER_SIGNER_PRIVATE_KEY"

for svc in vault-release buyer-agent provider-alpha provider-beta; do
  clock=$(docker compose exec -T "$svc" sh -c 'env | grep -c "^TEST_CLOCK_OFFSET_SECONDS=" || true' | tr -d '\r')
  [ "$clock" = "0" ] && pass "$svc has no test clock offset" || flunk "$svc sets TEST_CLOCK_OFFSET_SECONDS"
done

for svc in vault-release buyer-agent provider-alpha provider-beta; do
  files=$(docker compose exec -T "$svc" sh -c 'ls -A /run/secrets 2>/dev/null | tr "\n" " "' | tr -d '\r' | sed 's/ $//')
  [ -z "$files" ] && pass "$svc has no mounted secret file" || flunk "$svc has mounted secret files: $files"
  other=$(docker compose exec -T "$svc" sh -c 'env | cut -d= -f1 | grep -E "^(DEPLOYER|RELAYER)" | tr "\n" " "' | tr -d '\r' | sed 's/ $//')
  [ -z "$other" ] && pass "$svc holds no deployer or relayer key" || flunk "$svc holds: $other"
done

[ "$fail" -eq 0 ] && echo "isolation check: all passed" || echo "isolation check: FAILED"
exit "$fail"
