# Euthyna

## Run and verify local orders

From a fresh clone, install nvm, pnpm, Python 3, Forge, Cast, Anvil and Docker Compose. Start the Docker engine.

```bash
bash apps/services/scripts/run-local-orders.sh
```

The script installs the locked dependencies, builds the packages and contracts, generates the local role files, and runs `pnpm test:keys`, the services tests, the contract tests and `pnpm test:acceptance`. It starts a separate chain and Compose project for the five orders. It runs `pnpm stack:up`, `pnpm check:isolation` and `apps/services/scripts/run-order.ts`.

The script verifies the first settlement with `packages/verifier/bin/verifyctl.js`, exercises the three connection modes with `apps/services/scripts/outage.ts` and freezes the results with `apps/services/scripts/freeze-evidence.ts`. It removes the containers and volumes and prints the output directory.

### Keys

`pnpm keys:generate` writes one key set to `docker/secrets/`:

| File | Mode | Holds |
| :--- | :--- | :--- |
| `vault-release.env` | 0400 | `BANK_AUTHORITY_PRIVATE_KEY`, `RELEASE_AUTHORITY_PRIVATE_KEY` |
| `buyer-agent.env` | 0400 | `BUYER_AGENT_PRIVATE_KEY` |
| `provider-alpha.env` | 0400 | `PROVIDER_SIGNER_PRIVATE_KEY` |
| `provider-beta.env` | 0400 | `PROVIDER_SIGNER_PRIVATE_KEY` |
| `payout-keys.host.env` | 0400 | the two payout keys; no container reads it |
| `addresses.json` | 0644 | the public addresses |

The directory is mode 0700. Git and the image build both ignore it. `docker/addresses.json` is a committed link to `secrets/addresses.json`. The generator prints the public addresses. Run `pnpm --silent keys:generate` for generator-only output. Pass no key material as arguments. Publication requires Python 3 on macOS or Linux with exclusive directory rename support.

If `docker/secrets` exists in any form, `keys:generate` refuses, exits 1 and writes nothing. There is no option to replace a key set.

### Rotating the keys

With the stack down:

```bash
docker compose down
rm -rf docker/secrets
pnpm keys:generate
EUTHYNA_DEPLOYMENT_DIR=<the deployment directory> pnpm stack:up
```

A killed writer may leave a staging directory. A new generation reclaims staging owned by a dead process before publishing. With an existing key set, generation refuses before cleanup. If the generator reports unconfirmed durability, the set has been published.

### Running the stack

With Anvil running on port 8545:

```bash
nvm use
pnpm install
pnpm keys:generate
pnpm --filter @euthyna/shared build
(cd contracts && forge soldeer install && forge build)
node apps/services/scripts/build-verifier.ts
pnpm test
unset EUTHYNA_DEPLOYMENT_DIR
dir="$(node apps/services/scripts/deploy-local.ts)" && export EUTHYNA_DEPLOYMENT_DIR="$dir"
docker compose build
pnpm stack:up
pnpm check:isolation
docker compose down -v
```

The directory is exported only when `deploy-local.ts` exits 0; after a failed deploy the variable stays unset and `pnpm stack:up` refuses. `deploy-local.ts` writes the deployment manifest and `chain.env` into a new directory, `.deployments/<chainId>-<vault>`, and prints its path. Before it sends any transaction it refuses a deployment path that already exists and creates a staging directory beside it; the staging directory is renamed to the deployment directory only after the deployment succeeds and both files read back, so a redeploy to a restarted Anvil that gives the same vault address needs another `--out-root`. A deployment or write that fails removes what it created. `pnpm stack:up` refuses unless `docker/secrets` is a directory and `EUTHYNA_DEPLOYMENT_DIR` names a directory holding `manifest.json` and `chain.env`, neither empty, with `chain.env` exactly what `deploy-local.ts` writes for that manifest; only then does it run `docker compose up -d --wait`. The signing domain comes from `chain.env` alone; the services have no default for it. Compose loads `$EUTHYNA_DEPLOYMENT_DIR/chain.env` and `docker/secrets/<service>.env` into each service’s environment. Compose mounts `docker/secrets/addresses.json` read-only at `/app/docker/addresses.json`. The payout key file stays on the host.

The order runner takes the same deployment directory: `node apps/services/scripts/run-order.ts order1 --deployment "$EUTHYNA_DEPLOYMENT_DIR"`.

`pnpm check:isolation` checks the running stack in this order:

1. The vault opens its store, and the buyer receives `EACCES` when opening that store.
2. Each service runs with its assigned UID and an empty capability bounding set.
3. Each service holds the expected private-key variable names.
4. Every service has an unset `TEST_CLOCK_OFFSET_SECONDS`.
5. The addresses derived from each service’s keys match `docker/secrets/addresses.json`.
6. A disposable container runs as root with the default capabilities and networking disabled. It scans regular files in the running vault’s image for PEM private-key blocks. The scan skips `/proc`, `/sys`, `/dev` and `/data` and leaves symbolic links alone. It reports header-only text and package-owned blocks. An unreadable path or a key block outside a package fails the check and names the path.
7. Each service has no mounted secret file and holds no deployer or relayer key.

## Claim limits

The runs settle test tokens on a local chain. Stages 1 and 2 check signatures and record consistency. A live Stage 3 PASS checks the configured chain. UNCONFIRMED leaves the settlement open. CACHED reports the saved receipt at its recorded block. The freeze index names missing artifacts.
