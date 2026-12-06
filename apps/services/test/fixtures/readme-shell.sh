set -eu
PATH=

record() { printf '%s\n' "$*" >> "$COMMAND_LOG"; }
nvm() { test "$*" = use && record nvm; }
pnpm() { record pnpm "$@"; }
forge() {
  case "$*" in
    'soldeer install'|build) record forge "$@" ;;
    *) return 1 ;;
  esac
}
anvil() {
  test "$*" = '--silent --host 127.0.0.1 --port 8545 --block-time 1' && record anvil
}
docker() {
  case "$*" in
    'compose up --build -d --wait'|'compose rm -sfv'|'compose down -v --rmi local') record "$@" ;;
    "image ls -q --filter reference=$EUTHYNA_IMAGE") record image ls; printf '%s\n' present ;;
    "image rm $EUTHYNA_IMAGE") record image rm ;;
    *) return 1 ;;
  esac
}
rm() { test "$*" = '-rf docker/secrets' && record rotate; }
mktemp() { test "$*" = -d && echo "$PWD/orders"; }

node() {
  case "$1" in
    -p) "$NODE_BIN" "$@" ;;
    apps/services/scripts/build-verifier.ts) test "$#" = 1 && record build-verifier ;;
    apps/services/scripts/deploy-local.ts)
      test "$#" = 1 && record deploy && echo deployment && return "$DEPLOY_STATUS" ;;
    apps/services/scripts/run-order.ts)
      test "$#" = 6 && test "$3 $4 $5 $6" = "--deployment deployment --out $PWD/orders" && record run "$2" ;;
    packages/verifier/bin/verifyctl.js)
      test "$#" = 10 && test "$2 $3 $5 $7 $9" = 'verify --manifest --bundle --tx --rpc' || return 1
      local bundle=${6#"$PWD/"}
      case "$4 $bundle $8 ${10}" in
        'deployment/manifest.json orders/order1-run/AuditBundle.json local1 http://127.0.0.1:8545'|\
        'deployment/manifest.json orders/order4-run/AuditBundle.json local4 http://127.0.0.1:8545'|\
        'apps/web/public/evidence/manifest.json apps/web/public/evidence/order1.json live1 https://rpc.test'|\
        'apps/web/public/evidence/manifest.json apps/web/public/evidence/order4.json live4 https://rpc.test')
          record verify "$bundle" ;;
        *) return 1 ;;
      esac ;;
    *) return 1 ;;
  esac
}
