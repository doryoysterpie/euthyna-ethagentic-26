# Euthyna

Euthyna is a verifiable record for AI agents at banks, exchanges and fintechs. It records what each agent was allowed to reach, what was released to it and what it decided, and anchors that record outside the institution, so an auditor can check it without access to the institution's systems. This entry builds one of its three planned agents end to end, a bank's rule-based purchasing agent paying an outside data provider on Sepolia. The exchange screening agent and the fintech reporting agent are designed and not built.

[Open the live site](https://doryoysterpie.github.io/euthyna-ethagentic-26/) or [verify both orders in the auditor](https://doryoysterpie.github.io/euthyna-ethagentic-26/auditor/).

## Run locally

Use a fresh clone with Bash, nvm, pnpm, Python 3, Foundry and Docker Compose. Start Docker. From the repository root, install dependencies and build the verifier. This setup also serves the Sepolia check below.

```bash
nvm use
pnpm install --frozen-lockfile
pnpm --filter @euthyna/shared build
node apps/services/scripts/build-verifier.ts
```

In a second terminal, start a local chain and leave it running.

```bash
anvil --silent --host 127.0.0.1 --port 8545 --block-time 1
```

### Running the stack

In the first terminal, generate local keys, deploy the contracts, then run and verify Order #1 and Order #4. The deploy command refuses an existing destination before sending a transaction. It prints the new directory after checking the manifest and chain settings. Each verifier report should show PASS for all three stages.

```bash
export COMPOSE_PROJECT_NAME="euthyna-demo-$$"
export EUTHYNA_IMAGE="local-services:$COMPOSE_PROJECT_NAME"
(
  set -e
  pnpm keys:generate
  (cd contracts && forge soldeer install && forge build)
  unset EUTHYNA_DEPLOYMENT_DIR
  dir="$(node apps/services/scripts/deploy-local.ts)" && export EUTHYNA_DEPLOYMENT_DIR="$dir"
  test -n "$EUTHYNA_DEPLOYMENT_DIR"
  source apps/services/scripts/demo-cleanup.sh
  trap stop_stack EXIT
  docker compose up --build -d --wait
  pnpm check:isolation
  orders="$(mktemp -d)"
  node apps/services/scripts/run-order.ts order1 --deployment "$dir" --out "$orders"
  node apps/services/scripts/run-order.ts order4 --deployment "$dir" --out "$orders"
  for order in "$orders"/order1-* "$orders"/order4-*; do
    tx="$(node -p 'require(process.argv[1]).txHash' "$order/settlement.json")"
    node packages/verifier/bin/verifyctl.js verify --manifest "$dir/manifest.json" --bundle "$order/AuditBundle.json" --tx "$tx" --rpc http://127.0.0.1:8545
  done
  stop_stack
  trap - EXIT
)
```

Compose loads `$EUTHYNA_DEPLOYMENT_DIR/chain.env` and `docker/secrets/<service>.env` into each service’s environment. Compose mounts `docker/secrets/addresses.json` read-only at `/app/docker/addresses.json`.

`pnpm check:isolation` checks the running stack in this order:

1. The vault opens its store, and the buyer receives `EACCES` when opening that store.
2. Each service runs with its assigned UID and an empty capability bounding set.
3. Each service holds the expected private-key variable names.
4. Every service has an unset `TEST_CLOCK_OFFSET_SECONDS`.
5. The addresses derived from each service’s keys match `docker/secrets/addresses.json`.
6. A disposable container runs as root with the default capabilities and networking disabled. It scans regular files in the running vault’s image for PEM private-key blocks. The scan skips `/proc`, `/sys`, `/dev` and `/data` and leaves symbolic links alone. It reports header-only text and package-owned blocks. An unreadable path or a key block outside a package fails the check and names the path.
7. Each service has no mounted secret file and holds no deployer or relayer key.

### Rotating the keys

To replace the local keys, keep Anvil running. Bring the stack down before removing the old set. Use the same Compose project name as the first run. If the checkout has several deployments, set `EUTHYNA_DEPLOYMENT_DIR` to the one used by that project.

```bash
(
  set -e
  : "${COMPOSE_PROJECT_NAME:?Set COMPOSE_PROJECT_NAME to the project used for the first run.}"
  export EUTHYNA_IMAGE="local-services:$COMPOSE_PROJECT_NAME"
  if [[ -z ${EUTHYNA_DEPLOYMENT_DIR:-} ]]; then
    previous=(.deployments/*/manifest.json)
    if [[ ${#previous[@]} != 1 || ! -f ${previous[0]} ]]; then
      printf '%s\n' 'Set EUTHYNA_DEPLOYMENT_DIR to the previous deployment directory.' >&2
      exit 1
    fi
    export EUTHYNA_DEPLOYMENT_DIR="$PWD/${previous[0]%/manifest.json}"
  fi
  test -f "$EUTHYNA_DEPLOYMENT_DIR/manifest.json"
  printf '%s\n' 'Using the previous deployment for key rotation.'
  source apps/services/scripts/demo-cleanup.sh
  stop_stack
  rm -rf docker/secrets
  pnpm keys:generate
  unset EUTHYNA_DEPLOYMENT_DIR
  dir="$(node apps/services/scripts/deploy-local.ts)" && export EUTHYNA_DEPLOYMENT_DIR="$dir"
  test -n "$EUTHYNA_DEPLOYMENT_DIR"
  trap stop_stack EXIT
  pnpm stack:up
  stop_stack
  trap - EXIT
)
```

Stop Anvil with Ctrl-C when finished.

## Verify on Sepolia

Use the verifier built above. The published manifest, bundles, transaction hashes and RPC addresses are in `apps/web/public/evidence`. This check reads Sepolia and needs no signing key.

```bash
(
  set -e
  evidence=apps/web/public/evidence
  endpoints="$(node -p 'require("./apps/web/public/evidence/rpc.json").join(" ")')"
  rpc=()
  for endpoint in $endpoints; do rpc+=(--rpc "$endpoint"); done
  for order in order1 order4; do
    tx="$(node -p 'require("./apps/web/public/evidence/settlements.json")[process.argv[1] + ".json"]' "$order")"
    node packages/verifier/bin/verifyctl.js verify --manifest "$evidence/manifest.json" --bundle "$evidence/$order.json" --tx "$tx" "${rpc[@]}"
  done
)
```

Order #1 pays beta 4.00 mUSDC. Order #4 pays alpha 3.00 mUSDC. The auditor links to each transaction.

## Claim limits

The payments use test tokens on Sepolia. Stages 1 and 2 check signatures and whether the records agree. A live Stage 3 PASS confirms the settlement on the configured chain. CACHED means the verifier checked a saved receipt at its recorded block. UNCONFIRMED means it could not confirm the settlement.

The exchange screening agent and the fintech reporting agent are designed and not built.

1. Customer field values and their salts never appear in a bundle or on Sepolia. Bundles do carry the salts that open field names, the policy and the verdict, so an auditor can see which fields were released and what was decided.
2. Times inside the records are what each signer stated. The Sepolia block that anchors an order is the only independent time.
3. Deliveries to providers travel over the local Docker network, which is trusted. Traffic between services is not encrypted.
4. A refused release is an unsigned HTTP error response, 403 for a policy refusal. An order with no eligible quote ends in a local record and nothing on Sepolia. Neither is anchored, so an operator could delete either one.
5. The purchasing agent is rule-based. It does not use a language model.
6. Recovery after a lost receipt, and refusal of a resend after the mandate expires, are tested at the service level. Recovery after a lost result is built but not tested. End-to-end acceptance tests for all three are in [PR #31](https://github.com/doryoysterpie/euthyna-ethagentic-26/pull/31), which has not landed.
7. Nothing in this entry is a regulatory, good-standing or sanctions finding. The vendor check compares against a synthetic table and reports only whether two values match.
