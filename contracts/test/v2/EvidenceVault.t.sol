// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test} from "forge-std/Test.sol";
import {EvidenceVault} from "../../src/v2/EvidenceVault.sol";

contract EvidenceVaultTest is Test {
    address internal constant INSTITUTION = address(1);
    address internal constant RELEASE = address(2);
    address internal constant OFFICER = address(3);
    address internal constant TOKEN = address(4);

    function testRejectsZeroInstitution() public {
        vm.expectRevert(EvidenceVault.ZeroAddress.selector);
        new EvidenceVault(address(0), RELEASE, OFFICER, TOKEN);
    }

    function testRejectsZeroReleaseAuthority() public {
        vm.expectRevert(EvidenceVault.ZeroAddress.selector);
        new EvidenceVault(INSTITUTION, address(0), OFFICER, TOKEN);
    }

    function testRejectsZeroOfficer() public {
        vm.expectRevert(EvidenceVault.ZeroAddress.selector);
        new EvidenceVault(INSTITUTION, RELEASE, address(0), TOKEN);
    }

    function testRejectsZeroPaymentToken() public {
        vm.expectRevert(EvidenceVault.ZeroAddress.selector);
        new EvidenceVault(INSTITUTION, RELEASE, OFFICER, address(0));
    }

    function testPublishesAuthoritiesTokenAndDomain() public {
        EvidenceVault vault = new EvidenceVault(INSTITUTION, RELEASE, OFFICER, TOKEN);
        assertEq(vault.institutionAuthority(), INSTITUTION, "institution authority");
        assertEq(vault.releaseAuthority(), RELEASE, "release authority");
        assertEq(vault.officer(), OFFICER, "officer");
        assertEq(address(vault.paymentToken()), TOKEN, "payment token");
        (bytes1 fields, string memory name, string memory version, uint256 chain, address verifier,,) =
            vault.eip712Domain();
        assertEq(bytes32(fields), bytes32(bytes1(0x0f)), "domain fields");
        assertEq(name, "EvidenceVault", "domain name");
        assertEq(version, "1", "domain version");
        assertEq(chain, block.chainid, "domain chain");
        assertEq(verifier, address(vault), "domain verifier");
    }
}
