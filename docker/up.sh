#!/bin/sh
# Starts the stack after checking that docker/secrets is a directory and that EUTHYNA_DEPLOYMENT_DIR
# names the directory deploy-local printed: it must hold manifest.json and chain.env, neither empty,
# with chain.env matching the manifest (apps/services/scripts/check-deployment.ts). Docker is not run
# unless every check passes. Extra arguments go to docker compose up.
set -eu
cd "$(dirname "$0")/.."
if [ ! -d docker/secrets ] || [ -L docker/secrets ]; then
  echo "stack:up refused: docker/secrets is not a directory. Run pnpm keys:generate first." >&2
  exit 1
fi
if [ -z "${EUTHYNA_DEPLOYMENT_DIR:-}" ]; then
  echo "stack:up refused: EUTHYNA_DEPLOYMENT_DIR is not set. Set it to the directory deploy-local printed." >&2
  exit 1
fi
node apps/services/scripts/check-deployment.ts "$EUTHYNA_DEPLOYMENT_DIR" || exit 1
exec docker compose up -d --wait "$@"
