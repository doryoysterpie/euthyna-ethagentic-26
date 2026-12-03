// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

library OrderRecords {
    string internal constant MANDATE_TYPE =
        "Mandate(bytes32 orderId,address buyerAgent,uint256 maxFee,bytes32 allowedFieldsCommit,bytes32 recordCommitment,uint64 issuedAt,uint64 expiry)";

    struct Mandate {
        bytes32 orderId;
        address buyerAgent;
        uint256 maxFee;
        bytes32 allowedFieldsCommit;
        bytes32 recordCommitment;
        uint64 issuedAt;
        uint64 expiry;
    }

    string internal constant QUOTE_ENVELOPE_TYPE =
        "QuoteEnvelope(bytes32 orderId,bytes32 mandateHash,address providerSigner,address payoutRecipient,uint256 fee,bytes32 requiredFieldsCommit,uint8 requiredFieldCount,uint64 quotedAt,uint64 quoteExpiry)";

    struct QuoteEnvelope {
        bytes32 orderId;
        bytes32 mandateHash;
        address providerSigner;
        address payoutRecipient;
        uint256 fee;
        bytes32 requiredFieldsCommit;
        uint8 requiredFieldCount;
        uint64 quotedAt;
        uint64 quoteExpiry;
    }

    string internal constant ORDER_ACCEPTANCE_TYPE =
        "OrderAcceptance(bytes32 orderId,bytes32 mandateHash,bytes32 selectedQuoteHash,bytes32 consideredQuotesRoot,uint256 agreedFee,address payoutRecipient,uint64 acceptedAt)";

    struct OrderAcceptance {
        bytes32 orderId;
        bytes32 mandateHash;
        bytes32 selectedQuoteHash;
        bytes32 consideredQuotesRoot;
        uint256 agreedFee;
        address payoutRecipient;
        uint64 acceptedAt;
    }

    string internal constant RELEASE_REQUEST_TYPE =
        "ReleaseRequest(bytes32 orderId,bytes32 acceptanceHash,bytes32 requestedFieldsCommit,uint64 requestedAt)";

    struct ReleaseRequest {
        bytes32 orderId;
        bytes32 acceptanceHash;
        bytes32 requestedFieldsCommit;
        uint64 requestedAt;
    }

    string internal constant DELIVERY_ACK_TYPE =
        "DeliveryAck(bytes32 orderId,bytes32 deliveryId,bytes32 releaseRequestHash,bytes32 releasedFieldsCommit,bytes32 recordCommitment,uint64 ackedAt)";

    struct DeliveryAck {
        bytes32 orderId;
        bytes32 deliveryId;
        bytes32 releaseRequestHash;
        bytes32 releasedFieldsCommit;
        bytes32 recordCommitment;
        uint64 ackedAt;
    }

    string internal constant RELEASE_RECEIPT_TYPE =
        "ReleaseReceipt(bytes32 orderId,bytes32 acceptanceHash,bytes32 releaseRequestHash,bytes32 deliveryId,bytes32 deliveryAckHash,bytes32 releasedFieldsCommit,uint64 authorizedAt,uint64 releasedAt)";

    struct ReleaseReceipt {
        bytes32 orderId;
        bytes32 acceptanceHash;
        bytes32 releaseRequestHash;
        bytes32 deliveryId;
        bytes32 deliveryAckHash;
        bytes32 releasedFieldsCommit;
        uint64 authorizedAt;
        uint64 releasedAt;
    }

    string internal constant VERIFICATION_RESULT_TYPE =
        "VerificationResult(bytes32 orderId,bytes32 releaseReceiptHash,bytes32 outcomeCommit,bool checkCompleted,uint256 invoicedFee,address payoutRecipient,uint64 completedAt)";

    struct VerificationResult {
        bytes32 orderId;
        bytes32 releaseReceiptHash;
        bytes32 outcomeCommit;
        bool checkCompleted;
        uint256 invoicedFee;
        address payoutRecipient;
        uint64 completedAt;
    }

    struct SignedMandate {
        Mandate message;
        bytes signature;
    }

    struct SignedQuoteEnvelope {
        QuoteEnvelope message;
        bytes signature;
    }

    struct SignedOrderAcceptance {
        OrderAcceptance message;
        bytes signature;
    }

    struct SignedReleaseReceipt {
        ReleaseReceipt message;
        bytes signature;
    }

    struct SignedVerificationResult {
        VerificationResult message;
        bytes signature;
    }

    struct SettlementEnvelope {
        SignedMandate mandate;
        SignedQuoteEnvelope winningQuote;
        SignedOrderAcceptance acceptance;
        SignedReleaseReceipt releaseReceipt;
        SignedVerificationResult result;
    }

    struct Digests {
        bytes32 mandate;
        bytes32 winningQuote;
        bytes32 acceptance;
        bytes32 releaseReceipt;
        bytes32 result;
    }

    function structHash(Mandate memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(MANDATE_TYPE)), message));
    }

    function structHash(QuoteEnvelope memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(QUOTE_ENVELOPE_TYPE)), message));
    }

    function structHash(OrderAcceptance memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(ORDER_ACCEPTANCE_TYPE)), message));
    }

    function structHash(ReleaseRequest memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(RELEASE_REQUEST_TYPE)), message));
    }

    function structHash(DeliveryAck memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(DELIVERY_ACK_TYPE)), message));
    }

    function structHash(ReleaseReceipt memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(RELEASE_RECEIPT_TYPE)), message));
    }

    function structHash(VerificationResult memory message) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(VERIFICATION_RESULT_TYPE)), message));
    }

    function evidenceBundleHash(bytes32 orderId, Digests memory d) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("SV_EVIDENCE_V1"),
                orderId,
                d.mandate,
                d.winningQuote,
                d.acceptance,
                d.releaseReceipt,
                d.result
            )
        );
    }
}
