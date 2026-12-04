// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SettlementFixture} from "./SettlementFixture.sol";
import {OrderRecords as R} from "../src/OrderRecords.sol";
import {SettlementVault} from "../src/SettlementVault.sol";

contract SettlementVaultTest is SettlementFixture {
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

    function testRejectsZeroDeploymentAddresses() public {
        address bank = vault.bankAuthority();
        address release = vault.releaseAuthority();
        bytes4 reason = SettlementVault.ZeroAddress.selector;
        vm.expectRevert(reason);
        new SettlementVault(address(0), release, token);
        vm.expectRevert(reason);
        new SettlementVault(bank, address(0), token);
        vm.expectRevert(reason);
        new SettlementVault(bank, release, IERC20(address(0)));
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

    function testSettlementAtFeeCapAndQuoteExpiry() public {
        R.SettlementEnvelope memory e = _env();
        uint256 fee = e.acceptance.message.agreedFee;
        uint64 expiry = e.releaseReceipt.message.authorizedAt;
        e.mandate.message.maxFee = fee;
        e.winningQuote.message.quoteExpiry = expiry;
        e.acceptance.message.acceptedAt = expiry;
        _signOrder(e, BrokenLink.None);

        address recipient = e.acceptance.message.payoutRecipient;
        uint256 balance = token.balanceOf(recipient);
        vault.settleOrder(e);
        assertTrue(vault.settledOrders(e.mandate.message.orderId));
        assertEq(token.balanceOf(recipient), balance + fee);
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
