# Euthyna

Euthyna is a verifiable record for AI agents at banks, exchanges and fintechs. It records what each agent was allowed to reach, what was released to it and what it decided, and anchors that record outside the institution, so an auditor can check it without access to the institution's systems. This entry builds one of its three planned agents end to end, a bank's rule-based purchasing agent paying an outside data provider on Sepolia. The exchange screening agent and the fintech reporting agent are designed and not built.

[Open the live site](https://doryoysterpie.github.io/euthyna-ethagentic-26/) or [verify both orders in the auditor](https://doryoysterpie.github.io/euthyna-ethagentic-26/auditor/).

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

The payments use test tokens on Sepolia. Stages 1 and 2 check signatures and whether the records agree. A live Stage 3 PASS confirms the settlement on the configured chain. CACHED means the verifier checked a saved receipt at its recorded block. UNCONFIRMED means it could not confirm the settlement.

The exchange screening agent and the fintech reporting agent are designed and not built.

1. Customer field values and their salts never appear in a bundle or on Sepolia. Bundles do carry the salts that open field names, the policy and the verdict, so an auditor can see which fields were released and what was decided.
2. Times inside the records are what each signer stated. The Sepolia block that anchors an order is the only independent time.
3. Deliveries to providers travel over the local Docker network, which is trusted. Traffic between services is not encrypted.
4. A refused release is an unsigned HTTP error response, 403 for a policy refusal. An order with no eligible quote ends in a local record and nothing on Sepolia. Neither is anchored, so an operator could delete either one.
5. The purchasing agent is rule-based. It does not use a language model.
6. Recovery after a lost receipt, and refusal of a resend after the mandate expires, are tested at the service level. Recovery after a lost result is built but not tested. End-to-end acceptance tests for all three are in [PR #31](https://github.com/doryoysterpie/euthyna-ethagentic-26/pull/31), which has not landed.
7. Nothing in this entry is a regulatory, good-standing or sanctions finding. The vendor check compares against a synthetic table and reports only whether two values match.


## Run locally

The local order runner is in [pull request #20](https://github.com/doryoysterpie/euthyna-ethagentic-26/pull/20). The [container guide](docker/README.md) covers the services in this revision.
