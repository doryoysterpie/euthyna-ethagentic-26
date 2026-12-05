#!/usr/bin/env bash
set -eo pipefail
umask 077
cd "$(dirname "$0")/../../.."
source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
nvm use
run_dir=$(mktemp -d)
run_id=$(node -p "require('node:crypto').randomUUID()")
pnpm install --frozen-lockfile
pnpm --filter @euthyna/shared build
(cd contracts && forge soldeer install && forge build)

(cd packages/verifier && pnpm install --frozen-lockfile && pnpm build)
pnpm --silent keys:generate >"$run_dir/key-generation.log"

pnpm test:keys
(cd apps/services && node --test --test-concurrency=2 'test/**/*.test.ts')
(cd contracts && forge test)
export COMPOSE_PROJECT_NAME="accept-$run_id"
export EUTHYNA_IMAGE="local-services:$COMPOSE_PROJECT_NAME"
stop_stack() {
  docker compose rm -sfv && docker compose down -v --rmi local || return 1
  local remaining
  remaining=$(docker image ls -q --filter "reference=$EUTHYNA_IMAGE") || return 1
  if [[ -n "$remaining" ]]; then
    docker image rm "$EUTHYNA_IMAGE"
  fi
}
trap stop_stack EXIT
pnpm test:acceptance --out "$run_dir/acceptance" >"$run_dir/acceptance.log"
tail -n 1 "$run_dir/acceptance.log"
stop_stack
trap - EXIT

export COMPOSE_PROJECT_NAME="orders-$run_id"
export EUTHYNA_IMAGE="local-services:$COMPOSE_PROJECT_NAME"
port=$(node -e 'const s=require("node:net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port); s.close()})')
rpc="http://127.0.0.1:$port"
anvil --silent --host 127.0.0.1 --port "$port" --block-time 1 &
chain_pid=$!
trap 'kill "$chain_pid" 2>/dev/null || true' EXIT
for attempt in {1..50}; do
  if cast chain-id --rpc-url "$rpc" >/dev/null 2>&1; then break; fi
  sleep 0.2
done
test "$(cast chain-id --rpc-url "$rpc")" = 31337
deployment=$(node apps/services/scripts/deploy-local.ts --rpc "$rpc" --out-root "$run_dir/deployments" --contracts-out "$PWD/contracts/out")
export EUTHYNA_DEPLOYMENT_DIR="$deployment"
trap 'stop_stack; kill "$chain_pid" 2>/dev/null || true' EXIT
docker compose build
pnpm stack:up --no-build
pnpm check:isolation
node apps/services/scripts/run-order.ts all --deployment "$deployment" --rpc "$rpc" --out "$run_dir/orders" >"$run_dir/orders.log"
tail -n 1 "$run_dir/orders.log"

order_dirs=("$run_dir"/orders/order1-*)
test "${#order_dirs[@]}" -eq 1
bundle="${order_dirs[0]}/AuditBundle.json"
tx=$(node -p 'require(process.argv[1]).txHash' "${order_dirs[0]}/settlement.json")
node packages/verifier/bin/verifyctl.js verify --manifest "$deployment/manifest.json" --bundle "$bundle" --rpc "$rpc" --tx "$tx" >"$run_dir/report.json"
node -e 'const r=require(process.argv[1]); console.log(...[r.stage1,r.stage2,r.stage3].map(s=>s.status))' "$run_dir/report.json"
node apps/services/scripts/outage.ts --rpc "$rpc" --manifest "$deployment/manifest.json" --bundle "$bundle" --tx "$tx" --out "$run_dir/outage" >"$run_dir/outage.jsonl"
node -e 'for(const line of require("node:fs").readFileSync(process.argv[1],"utf8").trim().split("\n")) { const r=JSON.parse(line); console.log(r.mode,...r.stages.map(s=>s.status)) }' "$run_dir/outage.jsonl"
stop_stack
kill "$chain_pid"
wait "$chain_pid" || true
trap - EXIT

node apps/services/scripts/freeze-evidence.ts --from "$run_dir/acceptance" --acceptance-log "$run_dir/acceptance.log" --to "$run_dir/frozen"
printf 'Run files: %s\n' "$run_dir"
