// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Script} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SettlementVault} from "../src/SettlementVault.sol";

contract DeploySepolia is Script {
    function run() external {
        uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address bank = vm.envAddress("BANK_AUTHORITY");
        address release = vm.envAddress("RELEASE_AUTHORITY");
        address buyer = vm.envAddress("BUYER_AGENT");

        string memory alpha =
            _provider("alpha", vm.envAddress("PROVIDER_ALPHA_SIGNER"), vm.envAddress("PROVIDER_ALPHA_PAYOUT"));
        string memory beta =
            _provider("beta", vm.envAddress("PROVIDER_BETA_SIGNER"), vm.envAddress("PROVIDER_BETA_PAYOUT"));
        vm.serializeString("providers", "alpha", alpha);
        string memory providers = vm.serializeString("providers", "beta", beta);

        vm.startBroadcast(key);
        MockUSDC usdc = new MockUSDC();
        SettlementVault vault = new SettlementVault(bank, release, usdc);
        usdc.mint(address(vault), 1_000_000_000);
        vm.stopBroadcast();
        require(usdc.balanceOf(address(vault)) == 1_000_000_000, "vault balance");

        string memory object = "deployment";
        vm.serializeAddress(object, "mockUSDC", address(usdc));
        vm.serializeAddress(object, "settlementVault", address(vault));
        vm.serializeUint(object, "paymentTokenDecimals", usdc.decimals());
        vm.serializeUint(object, "chainId", block.chainid);
        vm.serializeAddress(object, "bankAuthority", bank);
        vm.serializeAddress(object, "releaseAuthority", release);
        vm.serializeAddress(object, "buyerAgent", buyer);
        string memory manifest = vm.serializeString(object, "providers", providers);
        vm.writeJson(manifest, _manifestPath());
    }

    function _provider(string memory name, address signer, address payoutRecipient) internal returns (string memory) {
        vm.serializeAddress(name, "signer", signer);
        return vm.serializeAddress(name, "payoutRecipient", payoutRecipient);
    }

    function _manifestPath() internal pure virtual returns (string memory) {
        return "./deployment-manifest.sepolia.json";
    }
}
