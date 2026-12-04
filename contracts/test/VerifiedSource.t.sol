// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test} from "forge-std/Test.sol";

contract VerifiedSourceTest is Test {
    function testComparisonPinsSourceRevision() public view {
        string memory note = vm.readFile("./VERIFIED.md");
        assertTrue(
            vm.contains(note, "At revision `33f2da4`, `SettlementVault.sol`"), "comparison must pin revision 33f2da4"
        );
    }

    function testComparisonStartsAParagraph() public view {
        string memory note = vm.readFile("./VERIFIED.md");
        assertTrue(
            vm.contains(note, "`029f25d20a6ed71eb84c36e552d093f1a687e066`.\n\n"),
            "comparison must start a new paragraph"
        );
    }

    function testCreationInputAccountsForConstructorArguments() public view {
        string memory note = vm.readFile("./VERIFIED.md");
        assertTrue(
            vm.contains(
                note,
                "7,596-byte Sepolia deployment input consists of 7,500 bytes of creation bytecode built at `029f25d`"
            ),
            "deployment input must identify the tagged creation bytecode"
        );
        assertTrue(
            vm.contains(note, "plus 96 bytes of ABI-encoded constructor arguments"),
            "deployment input must include 96 constructor bytes"
        );
    }
}
