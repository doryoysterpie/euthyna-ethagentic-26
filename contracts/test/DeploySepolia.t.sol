// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {DeploySepolia} from "../script/DeploySepolia.s.sol";

string constant TEST_MANIFEST = "./cache/deployment-manifest.test.json";

contract TestManifestDeployment is DeploySepolia {
    function productionManifestPath() external pure returns (string memory) {
        return super._manifestPath();
    }

    function _manifestPath() internal pure override returns (string memory) {
        return TEST_MANIFEST;
    }
}

contract DeploySepoliaTest is Test {
    string private constant MNEMONIC = "test test test test test test test test test test test junk";

    function testProductionManifestPath() public {
        assertEq(new TestManifestDeployment().productionManifestPath(), "./deployment-manifest.sepolia.json");
    }

    function testWrittenManifestKeysAndValues() public {
        vm.chainId(11155111);
        uint256 deployerKey = vm.deriveKey(MNEMONIC, 0);
        address[7] memory accounts;
        for (uint32 i; i < accounts.length; ++i) {
            accounts[i] = vm.addr(vm.deriveKey(MNEMONIC, i));
        }

        vm.setEnv("DEPLOYER_PRIVATE_KEY", vm.toString(deployerKey));
        vm.setEnv("BANK_AUTHORITY", vm.toString(accounts[0]));
        vm.setEnv("RELEASE_AUTHORITY", vm.toString(accounts[1]));
        vm.setEnv("BUYER_AGENT", vm.toString(accounts[2]));
        vm.setEnv("PROVIDER_ALPHA_SIGNER", vm.toString(accounts[3]));
        vm.setEnv("PROVIDER_ALPHA_PAYOUT", vm.toString(accounts[5]));
        vm.setEnv("PROVIDER_BETA_SIGNER", vm.toString(accounts[4]));
        vm.setEnv("PROVIDER_BETA_PAYOUT", vm.toString(accounts[6]));

        uint256 nonce = vm.getNonce(accounts[0]);
        new TestManifestDeployment().run();
        string memory json = vm.readFile(TEST_MANIFEST);
        assertEq(vm.parseJsonKeys(json, "$").length, 8, "manifest key count");
        assertEq(vm.parseJsonUint(json, ".chainId"), 11155111);
        assertEq(vm.parseJsonAddress(json, ".mockUSDC"), vm.computeCreateAddress(accounts[0], nonce));
        assertEq(vm.parseJsonAddress(json, ".settlementVault"), vm.computeCreateAddress(accounts[0], nonce + 1));
        MockUSDC token = MockUSDC(vm.parseJsonAddress(json, ".mockUSDC"));
        assertEq(
            token.balanceOf(vm.parseJsonAddress(json, ".settlementVault")), 1_000_000_000, "manifest vault balance"
        );
        assertEq(vm.parseJsonUint(json, ".paymentTokenDecimals"), 6);
        assertEq(vm.parseJsonAddress(json, ".bankAuthority"), accounts[0]);
        assertEq(vm.parseJsonAddress(json, ".releaseAuthority"), accounts[1]);
        assertEq(vm.parseJsonAddress(json, ".buyerAgent"), accounts[2]);

        assertEq(vm.parseJsonKeys(json, ".providers").length, 2);
        assertEq(vm.parseJsonKeys(json, ".providers.alpha").length, 2);
        assertEq(vm.parseJsonAddress(json, ".providers.alpha.signer"), accounts[3]);
        assertEq(vm.parseJsonAddress(json, ".providers.alpha.payoutRecipient"), accounts[5]);
        assertEq(vm.parseJsonKeys(json, ".providers.beta").length, 2);
        assertEq(vm.parseJsonAddress(json, ".providers.beta.signer"), accounts[4]);
        assertEq(vm.parseJsonAddress(json, ".providers.beta.payoutRecipient"), accounts[6]);
        vm.removeFile(TEST_MANIFEST);
    }
}
