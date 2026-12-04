// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {SettlementFixture} from "./SettlementFixture.sol";
import {OrderRecords as R} from "../src/OrderRecords.sol";
import {SettlementVault} from "../src/SettlementVault.sol";

contract SettlementFuzzTest is SettlementFixture {
    function testFuzzSignedField(uint8 record, uint8 field, uint256 delta) public {
        R.SettlementEnvelope memory e = _env();
        record %= 5;
        if (record == 0) _changeMandate(e.mandate.message, field, delta);
        if (record == 1) _changeQuoteEnvelope(e.winningQuote.message, field, delta);
        if (record == 2) _changeOrderAcceptance(e.acceptance.message, field, delta);
        if (record == 3) _changeReleaseReceipt(e.releaseReceipt.message, field, delta);
        if (record == 4) _changeVerificationResult(e.result.message, field, delta);
        _expect(e, SettlementVault.BadSignature.selector);
    }

    function testFuzzSignatureByte(uint8 record, uint8 offset, bytes1 delta) public {
        R.SettlementEnvelope memory e = _env();
        bytes[5] memory signatures = [
            e.mandate.signature,
            e.winningQuote.signature,
            e.acceptance.signature,
            e.releaseReceipt.signature,
            e.result.signature
        ];
        bytes memory selected = signatures[record % 5];
        selected[offset % selected.length] ^= delta == 0 ? bytes1(0x01) : delta;
        _expect(e, SettlementVault.BadSignature.selector);
    }

    function _changeMandate(R.Mandate memory m, uint8 field, uint256 delta) private pure {
        field %= 7;
        if (field == 0) m.orderId ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 1) m.buyerAgent = address(uint160(m.buyerAgent) ^ (uint160(delta) == 0 ? 1 : uint160(delta)));
        if (field == 2) m.maxFee ^= delta == 0 ? 1 : delta;
        if (field == 3) m.allowedFieldsCommit ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 4) m.recordCommitment ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 5) m.issuedAt ^= uint64(delta) == 0 ? 1 : uint64(delta);
        if (field == 6) m.expiry ^= uint64(delta) == 0 ? 1 : uint64(delta);
    }

    function _changeQuoteEnvelope(R.QuoteEnvelope memory m, uint8 field, uint256 delta) private pure {
        field %= 9;
        if (field == 0) m.orderId ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 1) m.mandateHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 2) {
            m.providerSigner = address(uint160(m.providerSigner) ^ (uint160(delta) == 0 ? 1 : uint160(delta)));
        }
        if (field == 3) {
            m.payoutRecipient = address(uint160(m.payoutRecipient) ^ (uint160(delta) == 0 ? 1 : uint160(delta)));
        }
        if (field == 4) m.fee ^= delta == 0 ? 1 : delta;
        if (field == 5) m.requiredFieldsCommit ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 6) m.requiredFieldCount ^= uint8(delta) == 0 ? 1 : uint8(delta);
        if (field == 7) m.quotedAt ^= uint64(delta) == 0 ? 1 : uint64(delta);
        if (field == 8) m.quoteExpiry ^= uint64(delta) == 0 ? 1 : uint64(delta);
    }

    function _changeOrderAcceptance(R.OrderAcceptance memory m, uint8 field, uint256 delta) private pure {
        field %= 7;
        if (field == 0) m.orderId ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 1) m.mandateHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 2) m.selectedQuoteHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 3) m.consideredQuotesRoot ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 4) m.agreedFee ^= delta == 0 ? 1 : delta;
        if (field == 5) {
            m.payoutRecipient = address(uint160(m.payoutRecipient) ^ (uint160(delta) == 0 ? 1 : uint160(delta)));
        }
        if (field == 6) m.acceptedAt ^= uint64(delta) == 0 ? 1 : uint64(delta);
    }

    function _changeReleaseReceipt(R.ReleaseReceipt memory m, uint8 field, uint256 delta) private pure {
        field %= 8;
        if (field == 0) m.orderId ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 1) m.acceptanceHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 2) m.releaseRequestHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 3) m.deliveryId ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 4) m.deliveryAckHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 5) m.releasedFieldsCommit ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 6) m.authorizedAt ^= uint64(delta) == 0 ? 1 : uint64(delta);
        if (field == 7) m.releasedAt ^= uint64(delta) == 0 ? 1 : uint64(delta);
    }

    function _changeVerificationResult(R.VerificationResult memory m, uint8 field, uint256 delta) private pure {
        field %= 7;
        if (field == 0) m.orderId ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 1) m.releaseReceiptHash ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 2) m.outcomeCommit ^= bytes32(delta == 0 ? 1 : delta);
        if (field == 3) m.checkCompleted = !m.checkCompleted;
        if (field == 4) m.invoicedFee ^= delta == 0 ? 1 : delta;
        if (field == 5) {
            m.payoutRecipient = address(uint160(m.payoutRecipient) ^ (uint160(delta) == 0 ? 1 : uint160(delta)));
        }
        if (field == 6) m.completedAt ^= uint64(delta) == 0 ? 1 : uint64(delta);
    }
}
