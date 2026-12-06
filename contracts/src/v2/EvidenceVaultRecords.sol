// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

library EvidenceVaultRecords {
    bytes32 internal constant TAG_VAL = keccak256("SV_VAL_V1");
    bytes32 internal constant TAG_RECORD = keccak256("SV_RECORD_V1");
    bytes32 internal constant TAG_FIELDS = keccak256("SV_FIELDS_V1");
    bytes32 internal constant TAG_OUTCOME = keccak256("SV_OUTCOME_V1");
    bytes32 internal constant TAG_QUOTES = keccak256("SV_QUOTES_V1");
    bytes32 internal constant TAG_DELIVERY = keccak256("SV_DELIVERY_V1");
    bytes32 internal constant TAG_EVIDENCE = keccak256("SV_EVIDENCE_V1");

    uint8 internal constant FAMILY_PURCHASING = 1;
    uint8 internal constant FAMILY_SCREENING = 2;
    uint8 internal constant FAMILY_REPORTING = 3;

    uint8 internal constant REFUSAL_BAD_SIGNATURE = 1;
    uint8 internal constant REFUSAL_UNKNOWN_MANDATE = 2;
    uint8 internal constant REFUSAL_BINDING_MISMATCH = 3;
    uint8 internal constant REFUSAL_OPENING_MISMATCH = 4;
    uint8 internal constant REFUSAL_FIELD_NOT_PERMITTED = 5;
    uint8 internal constant REFUSAL_FIELD_SET_MISMATCH = 6;
    uint8 internal constant REFUSAL_LIMIT_EXCEEDED = 7;
    uint8 internal constant REFUSAL_FEE_MISMATCH = 8;
    uint8 internal constant REFUSAL_RECIPIENT_MISMATCH = 9;
    uint8 internal constant REFUSAL_TIMESTAMP_ORDER = 10;
    uint8 internal constant REFUSAL_QUOTE_EXPIRED = 11;
    uint8 internal constant REFUSAL_MANDATE_EXPIRED = 12;
    uint8 internal constant REFUSAL_ORDER_RESERVED = 13;

    uint8 internal constant VERDICT_MATCH = 1;
    uint8 internal constant VERDICT_MISMATCH = 2;
    uint8 internal constant VERDICT_RELEASE_WITHDRAWAL = 3;
    uint8 internal constant VERDICT_HOLD_WITHDRAWAL = 4;
    uint8 internal constant VERDICT_DRAFT_WRITTEN = 5;

    error InvalidFamily(uint8 family);
    error UnexpectedFamily(uint8 expected, uint8 actual);
    error TaskIdMismatch(bytes32 expected, bytes32 actual);
    error InvalidReasonCode(uint8 reasonCode);
    error InvalidVerdictCode(uint8 verdictCode);
    error NonZeroFeeForFamily(uint8 family);
    error NonZeroRecipientForFamily(uint8 family);
    error NonZeroArtifactHashForFamily(uint8 family);
    error EmptyReceiptChain();
    error ReceiptChainLinkMismatch(uint256 index, bytes32 expectedParent, bytes32 actualParent);
    error FinalReceiptMismatch(bytes32 expected, bytes32 actual);

    string internal constant DOMAIN_NAME = "EvidenceVault";
    string internal constant DOMAIN_VERSION = "1";
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    string internal constant MANDATE_TYPE =
        "Mandate(bytes32 taskId,uint8 family,address agent,bytes32 humanRoleHash,uint256 maxFee,bytes32 allowedFieldsCommit,uint32 maxItems,uint32 maxItemsPerHour,bool countersignRequired,bytes32 recordCommitment,uint64 issuedAt,uint64 expiry)";
    bytes32 internal constant MANDATE_TYPEHASH = keccak256(bytes(MANDATE_TYPE));

    struct MandateV2 {
        bytes32 taskId;
        uint8 family;
        address agent;
        bytes32 humanRoleHash;
        uint256 maxFee;
        bytes32 allowedFieldsCommit;
        uint32 maxItems;
        uint32 maxItemsPerHour;
        bool countersignRequired;
        bytes32 recordCommitment;
        uint64 issuedAt;
        uint64 expiry;
    }

    string internal constant QUOTE_ENVELOPE_TYPE =
        "QuoteEnvelope(bytes32 taskId,bytes32 mandateHash,address providerSigner,address payoutRecipient,uint256 fee,bytes32 requiredFieldsCommit,uint8 requiredFieldCount,uint64 quotedAt,uint64 quoteExpiry)";
    bytes32 internal constant QUOTE_ENVELOPE_TYPEHASH = keccak256(bytes(QUOTE_ENVELOPE_TYPE));

    struct QuoteEnvelopeV2 {
        bytes32 taskId;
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
        "OrderAcceptance(bytes32 taskId,bytes32 mandateHash,bytes32 selectedQuoteHash,bytes32 consideredQuotesRoot,uint256 agreedFee,address payoutRecipient,uint64 acceptedAt)";
    bytes32 internal constant ORDER_ACCEPTANCE_TYPEHASH = keccak256(bytes(ORDER_ACCEPTANCE_TYPE));

    struct OrderAcceptanceV2 {
        bytes32 taskId;
        bytes32 mandateHash;
        bytes32 selectedQuoteHash;
        bytes32 consideredQuotesRoot;
        uint256 agreedFee;
        address payoutRecipient;
        uint64 acceptedAt;
    }

    string internal constant RELEASE_REQUEST_TYPE =
        "ReleaseRequest(bytes32 taskId,bytes32 parentHash,bytes32 requestedFieldsCommit,uint32 itemCount,uint64 requestedAt)";
    bytes32 internal constant RELEASE_REQUEST_TYPEHASH = keccak256(bytes(RELEASE_REQUEST_TYPE));

    struct ReleaseRequestV2 {
        bytes32 taskId;
        bytes32 parentHash;
        bytes32 requestedFieldsCommit;
        uint32 itemCount;
        uint64 requestedAt;
    }

    string internal constant DELIVERY_ACK_TYPE =
        "DeliveryAck(bytes32 taskId,bytes32 deliveryId,bytes32 releaseRequestHash,bytes32 releasedFieldsCommit,bytes32 recordCommitment,uint64 ackedAt)";
    bytes32 internal constant DELIVERY_ACK_TYPEHASH = keccak256(bytes(DELIVERY_ACK_TYPE));

    struct DeliveryAckV2 {
        bytes32 taskId;
        bytes32 deliveryId;
        bytes32 releaseRequestHash;
        bytes32 releasedFieldsCommit;
        bytes32 recordCommitment;
        uint64 ackedAt;
    }

    string internal constant RELEASE_RECEIPT_TYPE =
        "ReleaseReceipt(bytes32 taskId,bytes32 parentHash,bytes32 releaseRequestHash,bytes32 deliveryId,bytes32 deliveryAckHash,bytes32 releasedFieldsCommit,bytes32 approvalHash,uint64 authorizedAt,uint64 releasedAt)";
    bytes32 internal constant RELEASE_RECEIPT_TYPEHASH = keccak256(bytes(RELEASE_RECEIPT_TYPE));

    struct ReleaseReceiptV2 {
        bytes32 taskId;
        bytes32 parentHash;
        bytes32 releaseRequestHash;
        bytes32 deliveryId;
        bytes32 deliveryAckHash;
        bytes32 releasedFieldsCommit;
        bytes32 approvalHash;
        uint64 authorizedAt;
        uint64 releasedAt;
    }

    string internal constant ACTION_RECORD_TYPE =
        "ActionRecord(bytes32 taskId,bytes32 releaseReceiptHash,bytes32 outcomeCommit,bytes32 artifactHash,bool checkCompleted,uint256 invoicedFee,address payoutRecipient,uint64 completedAt)";
    bytes32 internal constant ACTION_RECORD_TYPEHASH = keccak256(bytes(ACTION_RECORD_TYPE));

    struct ActionRecordV2 {
        bytes32 taskId;
        bytes32 releaseReceiptHash;
        bytes32 outcomeCommit;
        bytes32 artifactHash;
        bool checkCompleted;
        uint256 invoicedFee;
        address payoutRecipient;
        uint64 completedAt;
    }

    string internal constant COUNTERSIGN_TYPE =
        "Countersign(bytes32 taskId,bytes32 actionRecordHash,bytes32 registerEntryHash,uint64 signedAt)";
    bytes32 internal constant COUNTERSIGN_TYPEHASH = keccak256(bytes(COUNTERSIGN_TYPE));

    struct CountersignV2 {
        bytes32 taskId;
        bytes32 actionRecordHash;
        bytes32 registerEntryHash;
        uint64 signedAt;
    }

    string internal constant RELEASE_APPROVAL_TYPE =
        "ReleaseApproval(bytes32 taskId,bytes32 releaseRequestHash,uint32 approvedItems,uint64 approvedAt)";
    bytes32 internal constant RELEASE_APPROVAL_TYPEHASH = keccak256(bytes(RELEASE_APPROVAL_TYPE));

    struct ReleaseApprovalV2 {
        bytes32 taskId;
        bytes32 releaseRequestHash;
        uint32 approvedItems;
        uint64 approvedAt;
    }

    string internal constant RELEASE_REFUSAL_TYPE =
        "ReleaseRefusal(bytes32 taskId,bytes32 releaseRequestHash,uint8 reasonCode,uint64 refusedAt)";
    bytes32 internal constant RELEASE_REFUSAL_TYPEHASH = keccak256(bytes(RELEASE_REFUSAL_TYPE));

    struct ReleaseRefusalV2 {
        bytes32 taskId;
        bytes32 releaseRequestHash;
        uint8 reasonCode;
        uint64 refusedAt;
    }

    struct EvidenceDigests {
        bytes32 mandate;
        bytes32 winningQuote;
        bytes32 acceptance;
        bytes32 releaseReceipt;
        bytes32 actionRecord;
        bytes32 countersign;
    }

    function domainSeparator(uint256 chainId, address verifyingContract) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes(DOMAIN_NAME)),
                keccak256(bytes(DOMAIN_VERSION)),
                chainId,
                verifyingContract
            )
        );
    }

    function _structHash(MandateV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(MANDATE_TYPEHASH, message));
    }

    function _structHash(QuoteEnvelopeV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(QUOTE_ENVELOPE_TYPEHASH, message));
    }

    function _structHash(OrderAcceptanceV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(ORDER_ACCEPTANCE_TYPEHASH, message));
    }

    function _structHash(ReleaseRequestV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(RELEASE_REQUEST_TYPEHASH, message));
    }

    function _structHash(DeliveryAckV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(DELIVERY_ACK_TYPEHASH, message));
    }

    function _structHash(ReleaseReceiptV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(RELEASE_RECEIPT_TYPEHASH, message));
    }

    function _structHash(ActionRecordV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(ACTION_RECORD_TYPEHASH, message));
    }

    function _structHash(CountersignV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(COUNTERSIGN_TYPEHASH, message));
    }

    function _structHash(ReleaseApprovalV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(RELEASE_APPROVAL_TYPEHASH, message));
    }

    function _structHash(ReleaseRefusalV2 memory message) private pure returns (bytes32) {
        return keccak256(abi.encode(RELEASE_REFUSAL_TYPEHASH, message));
    }

    function _digest(bytes32 domain, MandateV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, QuoteEnvelopeV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, OrderAcceptanceV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, ReleaseRequestV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, DeliveryAckV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, ReleaseReceiptV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, ActionRecordV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, CountersignV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, ReleaseApprovalV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function _digest(bytes32 domain, ReleaseRefusalV2 memory message) private pure returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(domain, _structHash(message));
    }

    function buildMandate(bytes32 domain, MandateV2 memory message) internal pure returns (bytes32) {
        requireValidMandateFee(message.family, message.maxFee);
        return _digest(domain, message);
    }

    /// @dev Validates Mandate family (purchasing) and taskId equality against the Mandate message.
    /// Does not check ECDSA signatures; Stage 1 / the contract checks the Mandate signature against the manifest.
    function buildQuoteEnvelope(bytes32 domain, MandateV2 memory mandate, QuoteEnvelopeV2 memory message)
        internal
        pure
        returns (bytes32)
    {
        requireValidFamily(mandate.family);
        if (mandate.family != FAMILY_PURCHASING) revert UnexpectedFamily(FAMILY_PURCHASING, mandate.family);
        if (message.taskId != mandate.taskId) revert TaskIdMismatch(mandate.taskId, message.taskId);
        return _digest(domain, message);
    }

    /// @dev Validates Mandate family (purchasing) and taskId equality against the Mandate message.
    /// Does not check ECDSA signatures; Stage 1 / the contract checks the Mandate signature against the manifest.
    function buildOrderAcceptance(bytes32 domain, MandateV2 memory mandate, OrderAcceptanceV2 memory message)
        internal
        pure
        returns (bytes32)
    {
        requireValidFamily(mandate.family);
        if (mandate.family != FAMILY_PURCHASING) revert UnexpectedFamily(FAMILY_PURCHASING, mandate.family);
        if (message.taskId != mandate.taskId) revert TaskIdMismatch(mandate.taskId, message.taskId);
        return _digest(domain, message);
    }

    function buildReleaseRequest(bytes32 domain, ReleaseRequestV2 memory message) internal pure returns (bytes32) {
        return _digest(domain, message);
    }

    function buildDeliveryAck(bytes32 domain, DeliveryAckV2 memory message) internal pure returns (bytes32) {
        return _digest(domain, message);
    }

    function buildReleaseReceipt(bytes32 domain, ReleaseReceiptV2 memory message) internal pure returns (bytes32) {
        return _digest(domain, message);
    }

    /// @dev Validates Mandate family, taskId equality, fee/recipient rules, and artifactHash against the Mandate message.
    /// Does not check ECDSA signatures; Stage 1 / the contract checks the Mandate signature against the manifest.
    function buildActionRecord(bytes32 domain, MandateV2 memory mandate, ActionRecordV2 memory message)
        internal
        pure
        returns (bytes32)
    {
        requireValidFamily(mandate.family);
        if (message.taskId != mandate.taskId) revert TaskIdMismatch(mandate.taskId, message.taskId);
        requireValidActionSettlement(mandate.family, message.invoicedFee, message.payoutRecipient);
        requireValidArtifactHash(mandate.family, message.artifactHash);
        return _digest(domain, message);
    }

    function verifyReceiptChain(
        bytes32 domain,
        bytes32 requestParentHash,
        ReleaseReceiptV2[] memory receipts,
        bytes32 actionReleaseReceiptHash
    ) internal pure returns (bytes32 lastReceiptDigest) {
        if (receipts.length == 0) revert EmptyReceiptChain();
        bytes32 expectedParent = requestParentHash;
        for (uint256 i; i < receipts.length; ++i) {
            if (receipts[i].parentHash != expectedParent) {
                revert ReceiptChainLinkMismatch(i, expectedParent, receipts[i].parentHash);
            }
            expectedParent = buildReleaseReceipt(domain, receipts[i]);
        }
        if (expectedParent != actionReleaseReceiptHash) {
            revert FinalReceiptMismatch(actionReleaseReceiptHash, expectedParent);
        }
        return expectedParent;
    }

    function buildCountersign(bytes32 domain, CountersignV2 memory message) internal pure returns (bytes32) {
        return _digest(domain, message);
    }

    function buildReleaseApproval(bytes32 domain, ReleaseApprovalV2 memory message) internal pure returns (bytes32) {
        return _digest(domain, message);
    }

    function buildReleaseRefusal(bytes32 domain, ReleaseRefusalV2 memory message) internal pure returns (bytes32) {
        requireValidReasonCode(message.reasonCode);
        return _digest(domain, message);
    }

    function fieldLeaf(
        bytes32 taskId,
        uint8 index,
        string memory fieldName,
        bytes32 fieldValueSalt,
        string memory canonicalValue
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TAG_VAL,
                taskId,
                index,
                keccak256(bytes(fieldName)),
                fieldValueSalt,
                keccak256(bytes(canonicalValue))
            )
        );
    }

    function recordCommitment(bytes32 taskId, bytes32[] memory leaves) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(TAG_RECORD, taskId, leaves));
    }

    function commitFieldSet(bytes32 salt, string memory canonicalSortedUniqueNamesJson) internal pure returns (bytes32) {
        return keccak256(abi.encode(TAG_FIELDS, salt, keccak256(bytes(canonicalSortedUniqueNamesJson))));
    }

    function outcomeCommit(bytes32 taskId, bytes32 resultOutcomeSalt, uint8 verdictCode) internal pure returns (bytes32) {
        requireValidVerdictCode(verdictCode);
        return keccak256(abi.encode(TAG_OUTCOME, taskId, resultOutcomeSalt, verdictCode));
    }

    function consideredQuotesRoot(bytes32[] memory quoteHashes) internal pure returns (bytes32) {
        uint256 len = quoteHashes.length;
        bytes32[] memory sorted = new bytes32[](len);
        for (uint256 i; i < len; ++i) {
            sorted[i] = quoteHashes[i];
        }
        for (uint256 i = 1; i < len; ++i) {
            bytes32 key = sorted[i];
            uint256 j = i;
            while (j > 0 && sorted[j - 1] > key) {
                sorted[j] = sorted[j - 1];
                --j;
            }
            sorted[j] = key;
        }
        return keccak256(abi.encode(TAG_QUOTES, keccak256(abi.encodePacked(sorted))));
    }

    function deliveryId(bytes32 taskId, bytes32 releaseRequestHash) internal pure returns (bytes32) {
        return keccak256(abi.encode(TAG_DELIVERY, taskId, releaseRequestHash));
    }

    function humanRoleHash(string memory roleName) internal pure returns (bytes32) {
        return keccak256(bytes(roleName));
    }

    function registerEntryHash(string memory name, string memory role, string memory status, uint64 asOfDate)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(keccak256(bytes(name)), keccak256(bytes(role)), keccak256(bytes(status)), asOfDate)
        );
    }

    function isValidFamily(uint8 family) internal pure returns (bool) {
        return family == FAMILY_PURCHASING || family == FAMILY_SCREENING || family == FAMILY_REPORTING;
    }

    function requireValidFamily(uint8 family) internal pure {
        if (!isValidFamily(family)) revert InvalidFamily(family);
    }

    function isValidReasonCode(uint8 reasonCode) internal pure returns (bool) {
        return reasonCode >= REFUSAL_BAD_SIGNATURE && reasonCode <= REFUSAL_ORDER_RESERVED;
    }

    function requireValidReasonCode(uint8 reasonCode) internal pure {
        if (!isValidReasonCode(reasonCode)) revert InvalidReasonCode(reasonCode);
    }

    function isValidVerdictCode(uint8 verdictCode) internal pure returns (bool) {
        return verdictCode >= VERDICT_MATCH && verdictCode <= VERDICT_DRAFT_WRITTEN;
    }

    function requireValidVerdictCode(uint8 verdictCode) internal pure {
        if (!isValidVerdictCode(verdictCode)) revert InvalidVerdictCode(verdictCode);
    }

    function requireValidMandateFee(uint8 family, uint256 maxFee) internal pure {
        requireValidFamily(family);
        if (family != FAMILY_PURCHASING && maxFee != 0) revert NonZeroFeeForFamily(family);
    }

    function requireValidActionSettlement(uint8 family, uint256 invoicedFee, address payoutRecipient) internal pure {
        requireValidFamily(family);
        if (family != FAMILY_PURCHASING) {
            if (invoicedFee != 0) revert NonZeroFeeForFamily(family);
            if (payoutRecipient != address(0)) revert NonZeroRecipientForFamily(family);
        }
    }

    function requireValidArtifactHash(uint8 family, bytes32 artifactHash) internal pure {
        requireValidFamily(family);
        if (family != FAMILY_REPORTING && artifactHash != bytes32(0)) revert NonZeroArtifactHashForFamily(family);
    }

    function evidenceBundleHash(bytes32 taskId, EvidenceDigests memory d) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TAG_EVIDENCE,
                taskId,
                d.mandate,
                d.winningQuote,
                d.acceptance,
                d.releaseReceipt,
                d.actionRecord,
                d.countersign
            )
        );
    }
}
