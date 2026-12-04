// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {OrderRecords as R} from "../src/OrderRecords.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SettlementVault} from "../src/SettlementVault.sol";

abstract contract SettlementFixture is Test {
    string internal constant MNEMONIC = "test test test test test test test test test test test junk";
    string internal json;
    bytes32 internal domain;
    bytes internal encodedEnvelope;
    MockUSDC internal token;
    SettlementVault internal vault;

    function setUp() public virtual {
        json = vm.readFile("../packages/shared/fixtures/order-fixture.json");
        uint256 chain = vm.parseJsonUint(json, ".domain.chainId");
        address target = vm.parseJsonAddress(json, ".domain.verifyingContract");
        domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(vm.parseJsonString(json, ".domain.name"))),
                keccak256(bytes(vm.parseJsonString(json, ".domain.version"))),
                chain,
                target
            )
        );
        vm.chainId(chain);
        address bank = vm.parseJsonAddress(json, ".accounts.bankAuthority");
        address release = vm.parseJsonAddress(json, ".accounts.releaseAuthority");
        token = new MockUSDC();
        vm.broadcast(bank);
        vault = new SettlementVault(bank, release, token);
        assertEq(address(vault), target);
        token.mint(address(vault), 1_000_000_000);

        R.SettlementEnvelope memory e;
        e.mandate = R.SignedMandate(abi.decode(_message("mandate", R.MANDATE_TYPE), (R.Mandate)), _sig("mandate"));
        e.winningQuote =
            R.SignedQuoteEnvelope(abi.decode(_message("beta", R.QUOTE_ENVELOPE_TYPE), (R.QuoteEnvelope)), _sig("beta"));
        e.acceptance = R.SignedOrderAcceptance(
            abi.decode(_message("acceptance", R.ORDER_ACCEPTANCE_TYPE), (R.OrderAcceptance)), _sig("acceptance")
        );
        e.releaseReceipt = R.SignedReleaseReceipt(
            abi.decode(_message("releaseReceipt", R.RELEASE_RECEIPT_TYPE), (R.ReleaseReceipt)), _sig("releaseReceipt")
        );
        e.result = R.SignedVerificationResult(
            abi.decode(_message("result", R.VERIFICATION_RESULT_TYPE), (R.VerificationResult)), _sig("result")
        );
        encodedEnvelope = abi.encode(e);
        vm.warp(e.result.message.completedAt);
    }

    function _message(string memory key, string memory schema) internal view returns (bytes memory) {
        return vm.parseJsonType(json, string.concat(".records.", key, ".message"), schema);
    }

    function _sig(string memory key) internal view returns (bytes memory) {
        return vm.parseJsonBytes(json, string.concat(".records.", key, ".signature"));
    }

    function _expected(string memory key) internal view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(".expectedDigests.", key));
    }

    function _env() internal view returns (R.SettlementEnvelope memory) {
        return abi.decode(encodedEnvelope, (R.SettlementEnvelope));
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, structHash);
    }

    function _sign(uint32 index, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(vm.deriveKey(MNEMONIC, index), digest);
        return abi.encodePacked(r, s, v);
    }

    enum BrokenLink {
        None,
        QuoteMandate,
        AcceptanceMandate,
        SelectedQuote,
        ReceiptAcceptance,
        ResultReceipt
    }

    function _signOrder(R.SettlementEnvelope memory e, BrokenLink broken) internal view {
        bytes32 mandate = _digest(R.structHash(e.mandate.message));
        e.mandate.signature = _sign(0, mandate);
        e.winningQuote.message.mandateHash = broken == BrokenLink.QuoteMandate ? bytes32(0) : mandate;
        bytes32 quote = _digest(R.structHash(e.winningQuote.message));
        e.winningQuote.signature = _sign(4, quote);
        e.acceptance.message.mandateHash = broken == BrokenLink.AcceptanceMandate ? bytes32(0) : mandate;
        e.acceptance.message.selectedQuoteHash = broken == BrokenLink.SelectedQuote ? bytes32(0) : quote;
        bytes32 acceptance = _digest(R.structHash(e.acceptance.message));
        e.acceptance.signature = _sign(2, acceptance);
        e.releaseReceipt.message.acceptanceHash = broken == BrokenLink.ReceiptAcceptance ? bytes32(0) : acceptance;
        bytes32 receipt = _digest(R.structHash(e.releaseReceipt.message));
        e.releaseReceipt.signature = _sign(1, receipt);
        e.result.message.releaseReceiptHash = broken == BrokenLink.ResultReceipt ? bytes32(0) : receipt;
        e.result.signature = _sign(4, _digest(R.structHash(e.result.message)));
    }

    function _expect(R.SettlementEnvelope memory e, bytes4 reason) internal {
        vm.expectRevert(reason);
        vault.settleOrder(e);
    }

    function _signedRevert(R.SettlementEnvelope memory e, bytes4 reason) internal {
        _signOrder(e, BrokenLink.None);
        _expect(e, reason);
    }
}
