# Euthyna

Euthyna is a verifiable record for AI agents at banks, exchanges and fintechs. It records what each agent was allowed to reach, what was released to it and what it decided, and anchors that record outside the institution, so an auditor can check it without access to the institution's systems. This entry builds one of its three planned agents end to end, a bank's rule-based purchasing agent paying an outside data provider on Sepolia. The exchange screening agent and the fintech reporting agent are designed and not built.

[Open the live site](https://doryoysterpie.github.io/euthyna-ethagentic-26/) or [verify both settlements in the auditor](https://doryoysterpie.github.io/euthyna-ethagentic-26/auditor/).

## Verify on Sepolia

From the repository root, use Bash, Node.js 26 and pnpm 11.10.0. Build the verifier.

```bash
(cd packages/verifier && pnpm install --frozen-lockfile && pnpm build)
```

The published manifest, bundles, transaction hashes and RPC addresses are in `apps/web/public/evidence`. This check reads Sepolia and needs no signing key.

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

The payments use test tokens on Sepolia. Stages 1 and 2 check signatures and whether the records agree. A live Stage 3 PASS confirms the settlement on the configured chain. CACHED means the verifier checked a saved receipt at its recorded block. UNCONFIRMED means it could not confirm the settlement. Timestamps are assertions by the signers.

The exchange screening agent and the fintech reporting agent are designed and not built.

## Run locally

The local order runner is in [pull request #20](https://github.com/doryoysterpie/euthyna-ethagentic-26/pull/20). The [container guide](docker/README.md) covers the services in this revision.
