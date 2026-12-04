# Verified source

Chain 11155111. Compiler `0.8.33+commit.64118f21`, Cancun, optimizer enabled with 200 runs. Source revision `029f25d20a6ed71eb84c36e552d093f1a687e066`.

At revision `33f2da4`, `SettlementVault.sol` adds `error ZeroAddress();` and rejects zero constructor addresses, producing 7,577 bytes of creation bytecode. The 7,596-byte Sepolia deployment input consists of 7,500 bytes of creation bytecode built at `029f25d` (tag `sepolia-settlement-deployment`) plus 96 bytes of ABI-encoded constructor arguments.

| Contract | Address | Creation | Runtime | Lookup |
| --- | --- | --- | --- | --- |
| MockUSDC | `0x84c012dB2276e8d066741C87828a8a7935B7bE8C` | exact | exact | [Source match](https://sourcify.dev/server/v2/contract/11155111/0x84c012dB2276e8d066741C87828a8a7935B7bE8C?fields=deployment) |
| SettlementVault | `0xD1a4Cf045f90eAA3880AA8Dcd29b14A217C739Bf` | exact | exact | [Source match](https://sourcify.dev/server/v2/contract/11155111/0xD1a4Cf045f90eAA3880AA8Dcd29b14A217C739Bf?fields=deployment) |
