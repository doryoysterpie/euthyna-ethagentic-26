// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {OrderRecords as R} from "../src/OrderRecords.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SettlementVault} from "../src/SettlementVault.sol";

contract SettlementVaultTest is Test {
    string private constant MNEMONIC = "test test test test test test test test test test test junk";
    string private json;
    bytes32 private domain;
    bytes private encodedEnvelope;
    MockUSDC private token;
    SettlementVault private vault;

    function setUp() public {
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

    function _message(string memory key, string memory schema) private view returns (bytes memory) {
        return vm.parseJsonType(json, string.concat(".records.", key, ".message"), schema);
    }

    function _sig(string memory key) private view returns (bytes memory) {
        return vm.parseJsonBytes(json, string.concat(".records.", key, ".signature"));
    }

    function _expected(string memory key) private view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(".expectedDigests.", key));
    }

    function _env() private view returns (R.SettlementEnvelope memory) {
        return abi.decode(encodedEnvelope, (R.SettlementEnvelope));
    }

    function _digest(bytes32 structHash) private view returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, structHash);
    }

    function _sign(uint32 index, bytes32 digest) private pure returns (bytes memory) {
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

    function _signOrder(R.SettlementEnvelope memory e, BrokenLink broken) private view {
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

    function _expect(R.SettlementEnvelope memory e, bytes4 reason) private {
        vm.expectRevert(reason);
        vault.settleOrder(e);
    }

    function _signedRevert(R.SettlementEnvelope memory e, bytes4 reason) private {
        _signOrder(e, BrokenLink.None);
        _expect(e, reason);
    }

    function testFixtureDigestParity() public view {
        R.SettlementEnvelope memory e = _env();
        R.Digests memory d = R.Digests(
            _digest(R.structHash(e.mandate.message)),
            _digest(R.structHash(e.winningQuote.message)),
            _digest(R.structHash(e.acceptance.message)),
            _digest(R.structHash(e.releaseReceipt.message)),
            _digest(R.structHash(e.result.message))
        );
        assertEq(d.mandate, _expected("mandate"), "mandate");
        R.QuoteEnvelope memory alpha = abi.decode(_message("alpha", R.QUOTE_ENVELOPE_TYPE), (R.QuoteEnvelope));
        assertEq(_digest(R.structHash(alpha)), _expected("alpha"), "alpha");
        assertEq(d.winningQuote, _expected("beta"), "beta");
        assertEq(d.acceptance, _expected("acceptance"), "acceptance");
        R.ReleaseRequest memory request =
            abi.decode(_message("releaseRequest", R.RELEASE_REQUEST_TYPE), (R.ReleaseRequest));
        assertEq(_digest(R.structHash(request)), _expected("releaseRequest"), "releaseRequest");
        R.DeliveryAck memory ack = abi.decode(_message("deliveryAck", R.DELIVERY_ACK_TYPE), (R.DeliveryAck));
        assertEq(_digest(R.structHash(ack)), _expected("deliveryAck"), "deliveryAck");
        assertEq(d.releaseReceipt, _expected("releaseReceipt"), "releaseReceipt");
        assertEq(d.result, _expected("result"), "result");
        assertEq(R.evidenceBundleHash(e.mandate.message.orderId, d), _expected("evidenceBundleHash"), "evidence");
    }

    function testSettlement() public {
        R.SettlementEnvelope memory e = _env();
        bytes32 id = e.mandate.message.orderId;
        address to = e.acceptance.message.payoutRecipient;
        uint256 fee = e.acceptance.message.agreedFee;
        bytes32 evidence = _expected("evidenceBundleHash");
        uint256 initial = token.balanceOf(address(vault));
        assertEq(token.name(), "Mock USDC");
        assertEq(token.symbol(), "mUSDC");
        assertEq(token.decimals(), 6);
        assertEq(vault.bankAuthority(), vm.parseJsonAddress(json, ".accounts.bankAuthority"));
        assertEq(vault.releaseAuthority(), vm.parseJsonAddress(json, ".accounts.releaseAuthority"));
        assertEq(address(vault.paymentToken()), address(token));
        vm.warp(e.mandate.message.expiry);
        vm.expectEmit(true, false, false, true, address(vault));
        emit SettlementVault.OrderSettled(id, evidence, to, fee);
        vault.settleOrder(e);
        assertTrue(vault.settledOrders(id));
        assertEq(vault.anchoredEvidence(id), evidence);
        assertEq(token.balanceOf(to), fee);
        assertEq(token.balanceOf(address(vault)), initial - fee);
    }

    function testOrderAlreadySettled() public {
        R.SettlementEnvelope memory e = _env();
        vault.settleOrder(e);
        _expect(e, SettlementVault.OrderAlreadySettled.selector);
    }

    function testBadSignature() public {
        for (uint256 i; i < 5; ++i) {
            R.SettlementEnvelope memory e = _env();
            bytes memory wrong = _sign(3, _expected("alpha"));
            if (i == 0) e.mandate.signature = wrong;
            if (i == 1) e.winningQuote.signature = wrong;
            if (i == 2) e.acceptance.signature = wrong;
            if (i == 3) e.releaseReceipt.signature = wrong;
            if (i == 4) e.result.signature = wrong;
            _expect(e, SettlementVault.BadSignature.selector);
        }
        R.SettlementEnvelope memory malformed = _env();
        malformed.mandate.signature = new bytes(64);
        _expect(malformed, SettlementVault.BadSignature.selector);
    }

    function testOrderBindingMismatch() public {
        for (uint256 i; i < 4; ++i) {
            R.SettlementEnvelope memory e = _env();
            if (i == 0) e.winningQuote.message.orderId = bytes32(0);
            if (i == 1) e.acceptance.message.orderId = bytes32(0);
            if (i == 2) e.releaseReceipt.message.orderId = bytes32(0);
            if (i == 3) e.result.message.orderId = bytes32(0);
            _signedRevert(e, SettlementVault.OrderBindingMismatch.selector);
        }
        for (uint256 i = 1; i <= uint256(BrokenLink.ResultReceipt); ++i) {
            R.SettlementEnvelope memory e = _env();
            _signOrder(e, BrokenLink(i));
            _expect(e, SettlementVault.OrderBindingMismatch.selector);
        }
    }

    function testFeeMismatch() public {
        R.SettlementEnvelope memory e = _env();
        e.winningQuote.message.fee++;
        _signedRevert(e, SettlementVault.FeeMismatch.selector);
        e = _env();
        e.result.message.invoicedFee++;
        _signedRevert(e, SettlementVault.FeeMismatch.selector);
    }

    function testFeeAboveCap() public {
        R.SettlementEnvelope memory e = _env();
        e.mandate.message.maxFee = e.acceptance.message.agreedFee - 1;
        _signedRevert(e, SettlementVault.FeeAboveCap.selector);
    }

    function testRecipientMismatch() public {
        R.SettlementEnvelope memory e = _env();
        e.winningQuote.message.payoutRecipient = address(this);
        _signedRevert(e, SettlementVault.RecipientMismatch.selector);
        e = _env();
        e.result.message.payoutRecipient = address(this);
        _signedRevert(e, SettlementVault.RecipientMismatch.selector);
    }

    function testFieldSetMismatch() public {
        R.SettlementEnvelope memory e = _env();
        e.releaseReceipt.message.releasedFieldsCommit = bytes32(0);
        _signedRevert(e, SettlementVault.FieldSetMismatch.selector);
    }

    function testCheckIncomplete() public {
        R.SettlementEnvelope memory e = _env();
        e.result.message.checkCompleted = false;
        _signedRevert(e, SettlementVault.CheckIncomplete.selector);
    }

    function testQuoteExpired() public {
        R.SettlementEnvelope memory e = _env();
        vm.warp(uint256(e.winningQuote.message.quoteExpiry) + 1);
        e.acceptance.message.acceptedAt = uint64(block.timestamp);
        _signedRevert(e, SettlementVault.QuoteExpired.selector);
        e = _env();
        e.releaseReceipt.message.authorizedAt = uint64(block.timestamp);
        _signedRevert(e, SettlementVault.QuoteExpired.selector);
    }

    function testResultFromFuture() public {
        R.SettlementEnvelope memory e = _env();
        vm.warp(e.result.message.completedAt - 1);
        _expect(e, SettlementVault.ResultFromFuture.selector);
    }

    function testMandateExpired() public {
        R.SettlementEnvelope memory e = _env();
        vm.warp(uint256(e.mandate.message.expiry) + 1);
        _expect(e, SettlementVault.MandateExpired.selector);
    }
}
