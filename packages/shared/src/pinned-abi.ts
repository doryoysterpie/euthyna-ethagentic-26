// The ABIs every runtime call uses, pinned from the forge build of contracts/src (SettlementVault.sol
// and MockUSDC.sol), with internalType removed. The deploy, the settlement, its read-back, the order
// runner and the verifier's Stage 3 encode and decode with these entries only. A build artifact is
// compared with them (checkArtifactAbi) and never merged into them or used for a lookup.
// apps/services/test/pinned-abi.test.ts requires each pinned ABI to equal the forge build's in full.

export const PINNED_ABI = {
  "SettlementVault": [
    {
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
    {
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
    {
      "type": "function",
      "name": "bankAuthority",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "eip712Domain",
      "inputs": [],
      "outputs": [
        {
          "name": "fields",
          "type": "bytes1"
        },
        {
          "name": "name",
          "type": "string"
        },
        {
          "name": "version",
          "type": "string"
        },
        {
          "name": "chainId",
          "type": "uint256"
        },
        {
          "name": "verifyingContract",
          "type": "address"
        },
        {
          "name": "salt",
          "type": "bytes32"
        },
        {
          "name": "extensions",
          "type": "uint256[]"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "paymentToken",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "releaseAuthority",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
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
    {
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
    {
      "type": "event",
      "name": "EIP712DomainChanged",
      "inputs": [],
      "anonymous": false
    },
    {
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
    {
      "type": "error",
      "name": "BadSignature",
      "inputs": []
    },
    {
      "type": "error",
      "name": "CheckIncomplete",
      "inputs": []
    },
    {
      "type": "error",
      "name": "FeeAboveCap",
      "inputs": []
    },
    {
      "type": "error",
      "name": "FeeMismatch",
      "inputs": []
    },
    {
      "type": "error",
      "name": "FieldSetMismatch",
      "inputs": []
    },
    {
      "type": "error",
      "name": "InvalidShortString",
      "inputs": []
    },
    {
      "type": "error",
      "name": "MandateExpired",
      "inputs": []
    },
    {
      "type": "error",
      "name": "OrderAlreadySettled",
      "inputs": []
    },
    {
      "type": "error",
      "name": "OrderBindingMismatch",
      "inputs": []
    },
    {
      "type": "error",
      "name": "QuoteExpired",
      "inputs": []
    },
    {
      "type": "error",
      "name": "RecipientMismatch",
      "inputs": []
    },
    {
      "type": "error",
      "name": "ResultFromFuture",
      "inputs": []
    },
    {
      "type": "error",
      "name": "SafeERC20FailedOperation",
      "inputs": [
        {
          "name": "token",
          "type": "address"
        }
      ]
    },
    {
      "type": "error",
      "name": "StringTooLong",
      "inputs": [
        {
          "name": "str",
          "type": "string"
        }
      ]
    },
    {
      "type": "error",
      "name": "ZeroAddress",
      "inputs": []
    }
  ],
  "MockUSDC": [
    {
      "type": "constructor",
      "inputs": [],
      "stateMutability": "nonpayable"
    },
    {
      "type": "function",
      "name": "allowance",
      "inputs": [
        {
          "name": "owner",
          "type": "address"
        },
        {
          "name": "spender",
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
    {
      "type": "function",
      "name": "approve",
      "inputs": [
        {
          "name": "spender",
          "type": "address"
        },
        {
          "name": "value",
          "type": "uint256"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "nonpayable"
    },
    {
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
    {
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
    {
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
    {
      "type": "function",
      "name": "name",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "string"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "symbol",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "string"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "totalSupply",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "transfer",
      "inputs": [
        {
          "name": "to",
          "type": "address"
        },
        {
          "name": "value",
          "type": "uint256"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "nonpayable"
    },
    {
      "type": "function",
      "name": "transferFrom",
      "inputs": [
        {
          "name": "from",
          "type": "address"
        },
        {
          "name": "to",
          "type": "address"
        },
        {
          "name": "value",
          "type": "uint256"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "nonpayable"
    },
    {
      "type": "event",
      "name": "Approval",
      "inputs": [
        {
          "name": "owner",
          "type": "address",
          "indexed": true
        },
        {
          "name": "spender",
          "type": "address",
          "indexed": true
        },
        {
          "name": "value",
          "type": "uint256",
          "indexed": false
        }
      ],
      "anonymous": false
    },
    {
      "type": "event",
      "name": "Transfer",
      "inputs": [
        {
          "name": "from",
          "type": "address",
          "indexed": true
        },
        {
          "name": "to",
          "type": "address",
          "indexed": true
        },
        {
          "name": "value",
          "type": "uint256",
          "indexed": false
        }
      ],
      "anonymous": false
    },
    {
      "type": "error",
      "name": "ERC20InsufficientAllowance",
      "inputs": [
        {
          "name": "spender",
          "type": "address"
        },
        {
          "name": "allowance",
          "type": "uint256"
        },
        {
          "name": "needed",
          "type": "uint256"
        }
      ]
    },
    {
      "type": "error",
      "name": "ERC20InsufficientBalance",
      "inputs": [
        {
          "name": "sender",
          "type": "address"
        },
        {
          "name": "balance",
          "type": "uint256"
        },
        {
          "name": "needed",
          "type": "uint256"
        }
      ]
    },
    {
      "type": "error",
      "name": "ERC20InvalidApprover",
      "inputs": [
        {
          "name": "approver",
          "type": "address"
        }
      ]
    },
    {
      "type": "error",
      "name": "ERC20InvalidReceiver",
      "inputs": [
        {
          "name": "receiver",
          "type": "address"
        }
      ]
    },
    {
      "type": "error",
      "name": "ERC20InvalidSender",
      "inputs": [
        {
          "name": "sender",
          "type": "address"
        }
      ]
    },
    {
      "type": "error",
      "name": "ERC20InvalidSpender",
      "inputs": [
        {
          "name": "spender",
          "type": "address"
        }
      ]
    }
  ]
} as const

export type PinnedContract = keyof typeof PINNED_ABI

/** An entry with internalType removed at every depth and its keys in one order, as JSON text. */
export function canonicalAbiEntry(x: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v)
          .filter((k) => k !== 'internalType')
          .sort()
          .map((k) => [k, walk((v as Record<string, unknown>)[k])]),
      )
    }
    return v
  }
  return JSON.stringify(walk(x))
}

/**
 * Throws an Error with the fixed message `<contract>: the artifact ABI differs from the pinned ABI`
 * unless `abi` is an array holding exactly the pinned entries: every entry an object, each equal in
 * full to one pinned entry (names, types, tuple components, indexed flags, anonymous flag, state
 * mutability), none held twice, and none missing. So an artifact entry outside the pinned set, an
 * error or event sharing a function's name, or a null entry is refused before anything uses it. The
 * message never quotes the ABI.
 */
export function checkArtifactAbi(abi: unknown, contract: PinnedContract): void {
  const fail = (): never => {
    throw new Error(`${contract}: the artifact ABI differs from the pinned ABI`)
  }
  if (!Array.isArray(abi)) return fail()
  const want = PINNED_ABI[contract].map(canonicalAbiEntry).sort()
  const got: string[] = []
  for (const entry of abi as unknown[]) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return fail()
    got.push(canonicalAbiEntry(entry))
  }
  got.sort()
  if (got.length !== want.length || got.some((g, i) => g !== want[i])) fail()
}
