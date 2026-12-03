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
        string memory manifest = vm.serializeAddress(object, "buyerAgent", buyer);
        vm.writeJson(manifest, "./deployment-manifest.sepolia.json");
    }
}
