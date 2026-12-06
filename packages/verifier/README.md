# Verify settlement records

## Install and build

From the root of a fresh clone, use Node.js 26 and pnpm 11.10.0. Run the following blocks in the same Bash session.

```bash
cd packages/verifier
pnpm install --frozen-lockfile
pnpm build
```

The verifier tests use `forge`, `cast` and `anvil` from Foundry. From `packages/verifier`, install the contract dependencies before running the suite.

```bash
(cd ../../contracts && forge soldeer install) && pnpm test
```

## Read the pinned evidence

```bash
git fetch origin 029f25d20a6ed71eb84c36e552d093f1a687e066
evidence=.local/sepolia
mkdir -p "$evidence"
git -C ../.. archive FETCH_HEAD:artifacts/evidence/sepolia | tar -x -C "$evidence"
rpc=()
while IFS= read -r url; do rpc+=(--rpc "$url"); done < <(node -e 'console.log(require("./" + process.argv[1] + "/rpc.json").join("\n"))' "$evidence")
tx() { node -p 'require("./" + process.argv[1] + "/settlements.json")["order" + process.argv[2] + ".json"]' "$evidence" "$1"; }
```

## Verify both orders

```bash
(
for order in 1 4; do
  node bin/verifyctl.js verify --manifest "$evidence/manifest.json" --bundle "$evidence/order$order.json" --tx "$(tx "$order")" "${rpc[@]}" || exit $?
done
)
```

## Verify offline and replay a receipt

Both commands print a JSON report and exit 1. Run them separately in a shell that continues after a nonzero exit.

```bash
node bin/verifyctl.js verify --manifest "$evidence/manifest.json" --bundle "$evidence/order1.json" --offline
node bin/verifyctl.js verify --manifest "$evidence/manifest.json" --bundle "$evidence/order1.json" --tx "$(tx 1)" --cache "$evidence/cache/order1.json"
```

## Decode both transactions

```bash
(
for order in 1 4; do
  node bin/verifyctl.js decode --tx "$(tx "$order")" --rpc "${rpc[1]}" || exit $?
done
)
```

Decode reads one transaction from one endpoint and prints the five signed records in its settlement calldata. It does not verify their signatures.

## Read a verification report

| Stage | Check |
| --- | --- |
| 1 | Checks the typed-data domain and recovers eight signatures against the manifest's bank, buyer, release authority and provider signers. |
| 2 | Recomputes record links, quote selection, commitments and openings. Checks allowed fields, fees, payout recipients, completion and timestamp order. |
| 3 | Checks chain and vault, successful receipt, block membership and timestamp, settlement event, token transfer and six getters at the receipt block. |

Each stage prints its number, status and any failing subjects. `PASS` means its checks succeeded. `FAIL` names each failed check. `UNCONFIRMED` includes the reason a receipt could not be checked. `VERIFIED LOCALLY` appears when stages 1 and 2 pass and stage 3 is unconfirmed. `CHAIN CONFIRMATION CACHED` gives the block number when a saved receipt passes replay. The following line identifies unsigned playback and says that the session did not independently confirm block time or the anchor.

Verify exits 0 when all three stages pass, 1 for any other report and 2 on input or execution errors. Fee base units are exact decimal strings.

In a bundle's JSON, every fee and time (`uint256` and `uint64`) is a decimal string with no sign, space or leading zero, because a JSON number loses precision above 2^53. `requiredFieldCount` and `verdictCode` (`uint8`) are JSON numbers. The other form is refused with exit code 2, and the error names the field and the reason.

| Failure code | Meaning |
| --- | --- |
| WRONG_DOMAIN | The chain ID or verifying contract differs from the manifest. |
| BAD_SIGNATURE | A signature is malformed, noncanonical or cannot be recovered. |
| UNTRUSTED_AUTHORITY | A recovered signer or named agent or signer differs from its pinned address. |
| NO_SELECTED_QUOTE | The selected digest identifies neither quote. |
| LINK_MISMATCH | An order ID, record reference, delivery ID, field commitment link or quote root differs. |
| OPENING_MISMATCH | An opening fails to reproduce its commitment or required field count. |
| FIELD_NOT_ALLOWED | The selected quote requests a field outside the mandate. |
| FEE_MISMATCH | The quote, acceptance and invoice disagree on the amount. |
| FEE_ABOVE_CAP | A fee exceeds the mandate maximum. |
| RECIPIENT_MISMATCH | A signed payout recipient differs from the selected provider's pinned recipient. |
| BAD_VERDICT | The opened verdict code is outside the accepted set. |
| CHECK_INCOMPLETE | The result's completion flag is false. |
| TIME_ORDER | The named pair of application timestamps is out of order. |
| WRONG_CHAIN | The endpoint or cached chain ID differs from the manifest. |
| WRONG_VAULT | The receipt destination or cached vault differs from the manifest. |
| TX_FAILED | The transaction is missing, failed or does not match its receipt and canonical block. |
| ANCHOR_HASH_MISMATCH | The settlement event or stored anchor differs from the expected order evidence or event values. |
| TRANSFER_MISMATCH | A matching token transfer from vault to recipient for the agreed fee is missing. |
| NOT_SETTLED | The settlement getter does not confirm the order. |
| BLOCK_TIME_OUT_OF_BOUNDS | The settlement timestamp falls before completion or after mandate expiry. |
| GETTER_MISMATCH | A bank, release authority, payment token or token decimals getter disagrees with the manifest. |
