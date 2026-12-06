import { toEventSignature, toFunctionSignature, type Abi } from 'viem';
import { InvalidArtifact } from './contracts.ts';

// The exact form of every ABI entry the runner and settle use, taken from the Solidity source
// (contracts/src/SettlementVault.sol and contracts/src/MockUSDC.sol, as compiled by forge, with
// internalType left out). An artifact entry is used only when it equals its pinned form in full:
// its name, every input and output name and type, each tuple's components, each event input's
// indexed flag, the event's anonymous flag and the function's state mutability. A difference that
// keeps the selector or topic but changes how data encodes or decodes (an indexed flag, an output
// type, a tuple component) is refused before anything is sent. Every encode and decode then uses the
// pinned entry, never the artifact's. test/pinned-abi.test.ts checks these against the forge build.

export const PINNED = {
  SettlementVault: {
    constructor: {
      "type": "constructor",
      "inputs": [
        {
          "name": "bank",
          "type": "address"
        },
        {
          "name": "release",
          "type": "address"
        },
        {
          "name": "token",
          "type": "address"
        }
      ],
      "stateMutability": "nonpayable"
    },
    settleOrder: {
      "type": "function",
      "name": "settleOrder",
      "inputs": [
        {
          "name": "env",
          "type": "tuple",
          "components": [
            {
              "name": "mandate",
              "type": "tuple",
              "components": [
                {
                  "name": "message",
                  "type": "tuple",
                  "components": [
                    {
                      "name": "orderId",
                      "type": "bytes32"
                    },
                    {
                      "name": "buyerAgent",
                      "type": "address"
                    },
                    {
                      "name": "maxFee",
                      "type": "uint256"
                    },
                    {
                      "name": "allowedFieldsCommit",
                      "type": "bytes32"
                    },
                    {
                      "name": "recordCommitment",
                      "type": "bytes32"
                    },
                    {
                      "name": "issuedAt",
                      "type": "uint64"
                    },
                    {
                      "name": "expiry",
                      "type": "uint64"
                    }
                  ]
                },
                {
                  "name": "signature",
                  "type": "bytes"
                }
              ]
            },
            {
              "name": "winningQuote",
              "type": "tuple",
              "components": [
                {
                  "name": "message",
                  "type": "tuple",
                  "components": [
                    {
                      "name": "orderId",
                      "type": "bytes32"
                    },
                    {
                      "name": "mandateHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "providerSigner",
                      "type": "address"
                    },
                    {
                      "name": "payoutRecipient",
                      "type": "address"
                    },
                    {
                      "name": "fee",
                      "type": "uint256"
                    },
                    {
                      "name": "requiredFieldsCommit",
                      "type": "bytes32"
                    },
                    {
                      "name": "requiredFieldCount",
                      "type": "uint8"
                    },
                    {
                      "name": "quotedAt",
                      "type": "uint64"
                    },
                    {
                      "name": "quoteExpiry",
                      "type": "uint64"
                    }
                  ]
                },
                {
                  "name": "signature",
                  "type": "bytes"
                }
              ]
            },
            {
              "name": "acceptance",
              "type": "tuple",
              "components": [
                {
                  "name": "message",
                  "type": "tuple",
                  "components": [
                    {
                      "name": "orderId",
                      "type": "bytes32"
                    },
                    {
                      "name": "mandateHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "selectedQuoteHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "consideredQuotesRoot",
                      "type": "bytes32"
                    },
                    {
                      "name": "agreedFee",
                      "type": "uint256"
                    },
                    {
                      "name": "payoutRecipient",
                      "type": "address"
                    },
                    {
                      "name": "acceptedAt",
                      "type": "uint64"
                    }
                  ]
                },
                {
                  "name": "signature",
                  "type": "bytes"
                }
              ]
            },
            {
              "name": "releaseReceipt",
              "type": "tuple",
              "components": [
                {
                  "name": "message",
                  "type": "tuple",
                  "components": [
                    {
                      "name": "orderId",
                      "type": "bytes32"
                    },
                    {
                      "name": "acceptanceHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "releaseRequestHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "deliveryId",
                      "type": "bytes32"
                    },
                    {
                      "name": "deliveryAckHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "releasedFieldsCommit",
                      "type": "bytes32"
                    },
                    {
                      "name": "authorizedAt",
                      "type": "uint64"
                    },
                    {
                      "name": "releasedAt",
                      "type": "uint64"
                    }
                  ]
                },
                {
                  "name": "signature",
                  "type": "bytes"
                }
              ]
            },
            {
              "name": "result",
              "type": "tuple",
              "components": [
                {
                  "name": "message",
                  "type": "tuple",
                  "components": [
                    {
                      "name": "orderId",
                      "type": "bytes32"
                    },
                    {
                      "name": "releaseReceiptHash",
                      "type": "bytes32"
                    },
                    {
                      "name": "outcomeCommit",
                      "type": "bytes32"
                    },
                    {
                      "name": "checkCompleted",
                      "type": "bool"
                    },
                    {
                      "name": "invoicedFee",
                      "type": "uint256"
                    },
                    {
                      "name": "payoutRecipient",
                      "type": "address"
                    },
                    {
                      "name": "completedAt",
                      "type": "uint64"
                    }
                  ]
                },
                {
                  "name": "signature",
                  "type": "bytes"
                }
              ]
            }
          ]
        }
      ],
      "outputs": [],
      "stateMutability": "nonpayable"
    },
    settledOrders: {
      "type": "function",
      "name": "settledOrders",
      "inputs": [
        {
          "name": "orderId",
          "type": "bytes32"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "view"
    },
    anchoredEvidence: {
      "type": "function",
      "name": "anchoredEvidence",
      "inputs": [
        {
          "name": "orderId",
          "type": "bytes32"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "bytes32"
        }
      ],
      "stateMutability": "view"
    },
    OrderSettled: {
      "type": "event",
      "name": "OrderSettled",
      "inputs": [
        {
          "name": "orderId",
          "type": "bytes32",
          "indexed": true
        },
        {
          "name": "evidenceBundleHash",
          "type": "bytes32",
          "indexed": false
        },
        {
          "name": "payoutRecipient",
          "type": "address",
          "indexed": false
        },
        {
          "name": "agreedFee",
          "type": "uint256",
          "indexed": false
        }
      ],
      "anonymous": false
    },
  },
  MockUSDC: {
    constructor: {
      "type": "constructor",
      "inputs": [],
      "stateMutability": "nonpayable"
    },
    mint: {
      "type": "function",
      "name": "mint",
      "inputs": [
        {
          "name": "to",
          "type": "address"
        },
        {
          "name": "amount",
          "type": "uint256"
        }
      ],
      "outputs": [],
      "stateMutability": "nonpayable"
    },
    balanceOf: {
      "type": "function",
      "name": "balanceOf",
      "inputs": [
        {
          "name": "account",
          "type": "address"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view"
    },
    decimals: {
      "type": "function",
      "name": "decimals",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "uint8"
        }
      ],
      "stateMutability": "pure"
    },
  },
} as const;

type Contract = keyof typeof PINNED;

/** The entry with internalType removed at every depth and the keys in one order, as JSON text. */
function canonical(x: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v)
          .filter((k) => k !== 'internalType')
          .sort()
          .map((k) => [k, walk((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(walk(x));
}

function signatureOf(i: Abi[number]): string | undefined {
  try {
    return i.type === 'function' ? toFunctionSignature(i) : i.type === 'event' ? toEventSignature(i) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pinned entry `key` of `contract`, once `abi` holds exactly one entry of that kind with its
 * signature (or exactly one constructor) and that entry equals the pinned form in full. Anything else
 * is InvalidArtifact with a fixed message naming the contract and the entry, never the ABI's text.
 */
export function pinnedEntry<C extends Contract, K extends keyof (typeof PINNED)[C] & string>(abi: Abi, contract: C, key: K): (typeof PINNED)[C][K] {
  const want = PINNED[contract][key] as unknown as Abi[number];
  const entry = want.type === 'constructor' ? 'its constructor' : signatureOf(want)!;
  const matches = abi.filter((i) => i.type === want.type && (want.type === 'constructor' || signatureOf(i) === entry));
  if (matches.length !== 1 || canonical(matches[0]) !== canonical(want)) {
    throw new InvalidArtifact(`${contract}: the ABI cannot encode ${entry}`);
  }
  return PINNED[contract][key];
}
