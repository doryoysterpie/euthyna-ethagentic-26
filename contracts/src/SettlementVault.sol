// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {OrderRecords as R} from "./OrderRecords.sol";

contract SettlementVault is EIP712 {
    using SafeERC20 for IERC20;

    address public immutable bankAuthority;
    address public immutable releaseAuthority;
    IERC20 public immutable paymentToken;

    mapping(bytes32 orderId => bool) public settledOrders;
    mapping(bytes32 orderId => bytes32) public anchoredEvidence;

    event OrderSettled(bytes32 indexed orderId, bytes32 evidenceBundleHash, address payoutRecipient, uint256 agreedFee);

    error OrderAlreadySettled();
    error BadSignature();
    error ZeroAddress();
    error OrderBindingMismatch();
    error FeeMismatch();
    error FeeAboveCap();
    error RecipientMismatch();
    error FieldSetMismatch();
    error CheckIncomplete();
    error QuoteExpired();
    error ResultFromFuture();
    error MandateExpired();

    constructor(address bank, address release, IERC20 token) EIP712("SettlementVault", "1") {
        if (bank == address(0) || release == address(0) || address(token) == address(0)) revert ZeroAddress();
        bankAuthority = bank;
        releaseAuthority = release;
        paymentToken = token;
    }

    function settleOrder(R.SettlementEnvelope calldata env) external {
        bytes32 orderId = env.mandate.message.orderId;
        _checkUnsettled(orderId);
        R.Digests memory d = _checkSignatures(env);
        _checkBindings(env, d, orderId);
        _checkFee(env);
        _checkRecipient(env);
        _checkFieldSet(env);
        _checkCompletion(env.result.message);
        _checkTime(env);
        _settle(orderId, d, env.acceptance.message);
    }

    function _checkUnsettled(bytes32 orderId) internal view {
        if (settledOrders[orderId]) revert OrderAlreadySettled();
    }

    function _checkSignatures(R.SettlementEnvelope calldata env) internal view returns (R.Digests memory d) {
        d.mandate = _hashTypedDataV4(R.structHash(env.mandate.message));
        d.winningQuote = _hashTypedDataV4(R.structHash(env.winningQuote.message));
        d.acceptance = _hashTypedDataV4(R.structHash(env.acceptance.message));
        d.releaseReceipt = _hashTypedDataV4(R.structHash(env.releaseReceipt.message));
        d.result = _hashTypedDataV4(R.structHash(env.result.message));

        address provider = env.winningQuote.message.providerSigner;
        _checkSigner(d.mandate, env.mandate.signature, bankAuthority);
        _checkSigner(d.winningQuote, env.winningQuote.signature, provider);
        _checkSigner(d.acceptance, env.acceptance.signature, env.mandate.message.buyerAgent);
        _checkSigner(d.releaseReceipt, env.releaseReceipt.signature, releaseAuthority);
        _checkSigner(d.result, env.result.signature, provider);
    }

    function _checkSigner(bytes32 digest, bytes calldata signature, address expected) internal pure {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        if (err != ECDSA.RecoverError.NoError || signer != expected) revert BadSignature();
    }

    function _checkBindings(R.SettlementEnvelope calldata env, R.Digests memory d, bytes32 orderId) internal pure {
        if (
            env.winningQuote.message.orderId != orderId || env.acceptance.message.orderId != orderId
                || env.releaseReceipt.message.orderId != orderId || env.result.message.orderId != orderId
                || env.winningQuote.message.mandateHash != d.mandate || env.acceptance.message.mandateHash != d.mandate
                || env.acceptance.message.selectedQuoteHash != d.winningQuote
                || env.releaseReceipt.message.acceptanceHash != d.acceptance
                || env.result.message.releaseReceiptHash != d.releaseReceipt
        ) revert OrderBindingMismatch();
    }

    function _checkFee(R.SettlementEnvelope calldata env) internal pure {
        uint256 fee = env.acceptance.message.agreedFee;
        if (fee != env.winningQuote.message.fee || fee != env.result.message.invoicedFee) revert FeeMismatch();
        if (fee > env.mandate.message.maxFee) revert FeeAboveCap();
    }

    function _checkRecipient(R.SettlementEnvelope calldata env) internal pure {
        address recipient = env.acceptance.message.payoutRecipient;
        if (recipient != env.winningQuote.message.payoutRecipient || recipient != env.result.message.payoutRecipient) {
            revert RecipientMismatch();
        }
    }

    function _checkFieldSet(R.SettlementEnvelope calldata env) internal pure {
        if (env.releaseReceipt.message.releasedFieldsCommit != env.winningQuote.message.requiredFieldsCommit) {
            revert FieldSetMismatch();
        }
    }

    function _checkCompletion(R.VerificationResult calldata result) internal pure {
        if (!result.checkCompleted) revert CheckIncomplete();
    }

    function _checkTime(R.SettlementEnvelope calldata env) internal view {
        uint64 quoteExpiry = env.winningQuote.message.quoteExpiry;
        if (env.acceptance.message.acceptedAt > quoteExpiry || env.releaseReceipt.message.authorizedAt > quoteExpiry) {
            revert QuoteExpired();
        }
        if (env.result.message.completedAt > block.timestamp) revert ResultFromFuture();
        if (block.timestamp > env.mandate.message.expiry) revert MandateExpired();
    }

    function _settle(bytes32 orderId, R.Digests memory d, R.OrderAcceptance calldata acceptance) internal {
        settledOrders[orderId] = true;
        bytes32 evidence = R.evidenceBundleHash(orderId, d);
        anchoredEvidence[orderId] = evidence;
        emit OrderSettled(orderId, evidence, acceptance.payoutRecipient, acceptance.agreedFee);
        paymentToken.safeTransfer(acceptance.payoutRecipient, acceptance.agreedFee);
    }
}
