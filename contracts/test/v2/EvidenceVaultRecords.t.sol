// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EvidenceVaultRecords as R} from "../../src/v2/EvidenceVaultRecords.sol";

contract ValidationCheckHarness {
    function checkFamily(uint8 family) external pure {
        R.requireValidFamily(family);
    }

    function checkReasonCode(uint8 reasonCode) external pure {
        R.requireValidReasonCode(reasonCode);
    }

    function checkMandateFee(uint8 family, uint256 maxFee) external pure {
        R.requireValidMandateFee(family, maxFee);
    }

    function checkActionSettlement(uint8 family, uint256 invoicedFee, address payoutRecipient) external pure {
        R.requireValidActionSettlement(family, invoicedFee, payoutRecipient);
    }
}

contract EvidenceVaultRecordsTest is Test {
    address internal constant FIXTURE_CONTRACT = 0x5FbDB2315678afecb367f032d93F642f64180aa3;

    function testFamilyValidationRefusesZeroAndOutOfRange() public {
        ValidationCheckHarness harness = new ValidationCheckHarness();
        assertFalse(R.isValidFamily(0));
        assertTrue(R.isValidFamily(R.FAMILY_PURCHASING));
        assertTrue(R.isValidFamily(R.FAMILY_SCREENING));
        assertTrue(R.isValidFamily(R.FAMILY_REPORTING));
        assertFalse(R.isValidFamily(4));

        harness.checkFamily(1);
        harness.checkFamily(2);
        harness.checkFamily(3);

        vm.expectRevert(abi.encodeWithSelector(R.InvalidFamily.selector, uint8(0)));
        harness.checkFamily(0);

        vm.expectRevert(abi.encodeWithSelector(R.InvalidFamily.selector, uint8(4)));
        harness.checkFamily(4);
    }

    function testNonZeroFeesAndRecipientRefusedInFamiliesBAndC() public {
        ValidationCheckHarness harness = new ValidationCheckHarness();
        harness.checkMandateFee(R.FAMILY_PURCHASING, 5000000);
        harness.checkMandateFee(R.FAMILY_SCREENING, 0);
        harness.checkMandateFee(R.FAMILY_REPORTING, 0);
        harness.checkActionSettlement(R.FAMILY_PURCHASING, 4000000, address(0xBEEF));
        harness.checkActionSettlement(R.FAMILY_SCREENING, 0, address(0));
        harness.checkActionSettlement(R.FAMILY_REPORTING, 0, address(0));

        vm.expectRevert(abi.encodeWithSelector(R.NonZeroFeeForFamily.selector, R.FAMILY_SCREENING));
        harness.checkMandateFee(R.FAMILY_SCREENING, 1);

        vm.expectRevert(abi.encodeWithSelector(R.NonZeroFeeForFamily.selector, R.FAMILY_REPORTING));
        harness.checkMandateFee(R.FAMILY_REPORTING, 1);

        vm.expectRevert(abi.encodeWithSelector(R.NonZeroFeeForFamily.selector, R.FAMILY_SCREENING));
        harness.checkActionSettlement(R.FAMILY_SCREENING, 1, address(0));

        vm.expectRevert(abi.encodeWithSelector(R.NonZeroRecipientForFamily.selector, R.FAMILY_REPORTING));
        harness.checkActionSettlement(R.FAMILY_REPORTING, 0, address(0xBEEF));
    }

    function testOrder1DigestAgreementAndLinks() public {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/order-1.json");
        bytes32 domain = _domain(json);

        R.MandateV2 memory mandate = _mandate(json);
        R.QuoteEnvelopeV2 memory beta = _quote(json, "beta");
        R.OrderAcceptanceV2 memory acceptance = _acceptance(json);
        R.ReleaseReceiptV2 memory receipt = _receipt(json);
        R.ActionRecordV2 memory action = _action(json);

        R.EvidenceDigests memory d = R.EvidenceDigests({
            mandate: R.digest(domain, mandate),
            winningQuote: R.digest(domain, beta),
            acceptance: R.digest(domain, acceptance),
            releaseReceipt: R.digest(domain, receipt),
            actionRecord: R.digest(domain, action),
            countersign: bytes32(0)
        });
        bytes32 bundleHash = R.evidenceBundleHash(mandate.taskId, d);

        assertEq(d.mandate, _expected(json, "mandate"), "order-1 mandate");
        assertEq(d.winningQuote, _expected(json, "beta"), "order-1 beta");
        assertEq(d.acceptance, _expected(json, "acceptance"), "order-1 acceptance");
        assertEq(d.releaseReceipt, _expected(json, "releaseReceipt"), "order-1 releaseReceipt");
        assertEq(d.actionRecord, _expected(json, "actionRecord"), "order-1 actionRecord");
        assertEq(bundleHash, _expected(json, "evidenceBundleHash"), "order-1 evidenceBundleHash");

        assertEq(ECDSA.recover(d.mandate, _sig(json, "mandate")), _account(json, "institutionAuthority"));
        assertEq(ECDSA.recover(d.winningQuote, _sig(json, "beta")), _account(json, "betaSigner"));
        assertEq(ECDSA.recover(d.acceptance, _sig(json, "acceptance")), _account(json, "agent"));
        assertEq(ECDSA.recover(d.releaseReceipt, _sig(json, "releaseReceipt")), _account(json, "releaseAuthority"));
        assertEq(ECDSA.recover(d.actionRecord, _sig(json, "actionRecord")), _account(json, "betaSigner"));

        assertEq(mandate.family, R.FAMILY_PURCHASING, "order-1 family");
        assertEq(mandate.humanRoleHash, R.humanRoleHash(vm.parseJsonString(json, ".openings.roleName")));
        assertEq(receipt.releasedFieldsCommit, beta.requiredFieldsCommit, "order-1 receipt releasedFieldsCommit");
        assertEq(receipt.parentHash, d.acceptance, "order-1 receipt parentHash");
        assertEq(receipt.approvalHash, bytes32(0), "order-1 approvalHash");
        assertEq(action.artifactHash, bytes32(0), "order-1 artifactHash");

        _checkOrder1Subrecords(json, domain, mandate.taskId, d.winningQuote, beta.requiredFieldsCommit, acceptance);

        emit log_named_bytes32("order-1.mandate", d.mandate);
        emit log_named_bytes32("order-1.beta", d.winningQuote);
        emit log_named_bytes32("order-1.acceptance", d.acceptance);
        emit log_named_bytes32("order-1.releaseReceipt", d.releaseReceipt);
        emit log_named_bytes32("order-1.actionRecord", d.actionRecord);
        emit log_named_bytes32("order-1.evidenceBundleHash", bundleHash);
    }

    function _checkOrder1Subrecords(
        string memory json,
        bytes32 domain,
        bytes32 taskId,
        bytes32 betaDigest,
        bytes32 requiredFieldsCommit,
        R.OrderAcceptanceV2 memory acceptance
    ) private {
        R.QuoteEnvelopeV2 memory alpha = _quote(json, "alpha");
        R.ReleaseRequestV2 memory request = _request(json);
        R.DeliveryAckV2 memory ack = _ack(json);

        bytes32 alphaDigest = R.digest(domain, alpha);
        bytes32 requestDigest = R.digest(domain, request);
        bytes32 ackDigest = R.digest(domain, ack);

        assertEq(alphaDigest, _expected(json, "alpha"), "order-1 alpha");
        assertEq(requestDigest, _expected(json, "releaseRequest"), "order-1 releaseRequest");
        assertEq(ackDigest, _expected(json, "deliveryAck"), "order-1 deliveryAck");

        assertEq(ECDSA.recover(alphaDigest, _sig(json, "alpha")), _account(json, "alphaSigner"));
        assertEq(ECDSA.recover(requestDigest, _sig(json, "releaseRequest")), _account(json, "agent"));
        assertEq(ECDSA.recover(ackDigest, _sig(json, "deliveryAck")), _account(json, "betaSigner"));

        assertEq(request.requestedFieldsCommit, requiredFieldsCommit, "order-1 requestedFieldsCommit");
        assertEq(ack.releasedFieldsCommit, requiredFieldsCommit, "order-1 ack releasedFieldsCommit");

        bytes32[] memory quotes = new bytes32[](2);
        quotes[0] = alphaDigest;
        quotes[1] = betaDigest;
        assertEq(R.consideredQuotesRoot(quotes), acceptance.consideredQuotesRoot, "order-1 quotes root");
        assertEq(R.deliveryId(taskId, requestDigest), ack.deliveryId, "order-1 deliveryId");

        emit log_named_bytes32("order-1.alpha", alphaDigest);
        emit log_named_bytes32("order-1.releaseRequest", requestDigest);
        emit log_named_bytes32("order-1.deliveryAck", ackDigest);
    }

    function testScreen1DigestAgreementAndLinks() public {
        _checkCountersignedFixture("../packages/shared/fixtures/v2/screen-1.json", "screen-1", R.FAMILY_SCREENING);
    }

    function testReport1DigestAgreementAndLinks() public {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/report-1.json");
        _checkCountersignedFixture("../packages/shared/fixtures/v2/report-1.json", "report-1", R.FAMILY_REPORTING);
        R.ActionRecordV2 memory action = _action(json);
        string memory draft = vm.parseJsonString(json, ".openings.result.draft");
        assertEq(action.artifactHash, keccak256(bytes(draft)), "report-1 draft hash");
    }

    function testSubstitutedDeliveryAckFailsReceiptLink() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/order-1.json");
        bytes32 domain = _domain(json);
        R.DeliveryAckV2 memory ack = _ack(json);
        R.ReleaseReceiptV2 memory receipt = _receipt(json);

        assertEq(R.digest(domain, ack), receipt.deliveryAckHash);
        ack.ackedAt += 1;
        assertTrue(R.digest(domain, ack) != receipt.deliveryAckHash, "substituted DeliveryAck must fail link");
    }

    function testSubstitutedLosingQuoteFailsConsideredQuotesRoot() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/order-1.json");
        bytes32 domain = _domain(json);
        R.QuoteEnvelopeV2 memory alpha = _quote(json, "alpha");
        R.QuoteEnvelopeV2 memory beta = _quote(json, "beta");
        R.OrderAcceptanceV2 memory acceptance = _acceptance(json);

        bytes32[] memory quotes = new bytes32[](2);
        quotes[0] = R.digest(domain, alpha);
        quotes[1] = R.digest(domain, beta);
        assertEq(R.consideredQuotesRoot(quotes), acceptance.consideredQuotesRoot);

        alpha.fee += 1;
        quotes[0] = R.digest(domain, alpha);
        assertTrue(
            R.consideredQuotesRoot(quotes) != acceptance.consideredQuotesRoot,
            "substituted losing quote must fail root"
        );
    }

    function testSubstitutedCountersignFailsActionRecordLink() public view {
        string[2] memory paths = [
            "../packages/shared/fixtures/v2/screen-1.json",
            "../packages/shared/fixtures/v2/report-1.json"
        ];
        for (uint256 i; i < paths.length; ++i) {
            string memory json = vm.readFile(paths[i]);
            bytes32 domain = _domain(json);
            R.ActionRecordV2 memory action = _action(json);
            R.CountersignV2 memory countersign = _countersign(json);

            bytes32 actionDigest = R.digest(domain, action);
            assertEq(countersign.actionRecordHash, actionDigest);
            countersign.actionRecordHash = keccak256(abi.encode(actionDigest));
            assertTrue(
                countersign.actionRecordHash != actionDigest,
                "substituted Countersign must fail actionRecordHash"
            );
            assertTrue(
                R.digest(domain, countersign) != _expected(json, "countersign"),
                "substituted Countersign digest must change"
            );
        }
    }

    function testReleaseApprovalAndMultiReceiptParentChain() public pure {
        bytes32 domain = R.domainSeparator(31337, FIXTURE_CONTRACT);
        bytes32 taskId = keccak256("multi-release-task");
        bytes32 mandateHash = keccak256("mandate");
        bytes32 requestHash = keccak256("request-1");

        R.ReleaseApprovalV2 memory approval = R.ReleaseApprovalV2({
            taskId: taskId,
            releaseRequestHash: requestHash,
            approvedItems: 1,
            approvedAt: 1800005015
        });
        bytes32 approvalDigest = R.digest(domain, approval);

        R.ReleaseReceiptV2 memory first = R.ReleaseReceiptV2({
            taskId: taskId,
            parentHash: mandateHash,
            releaseRequestHash: requestHash,
            deliveryId: R.deliveryId(taskId, requestHash),
            deliveryAckHash: keccak256("ack-1"),
            releasedFieldsCommit: keccak256("fields"),
            approvalHash: approvalDigest,
            authorizedAt: 1800005020,
            releasedAt: 1800005040
        });
        bytes32 firstDigest = R.digest(domain, first);

        R.ReleaseReceiptV2 memory second = R.ReleaseReceiptV2({
            taskId: taskId,
            parentHash: firstDigest,
            releaseRequestHash: keccak256("request-2"),
            deliveryId: R.deliveryId(taskId, keccak256("request-2")),
            deliveryAckHash: keccak256("ack-2"),
            releasedFieldsCommit: keccak256("fields"),
            approvalHash: bytes32(0),
            authorizedAt: 1800005050,
            releasedAt: 1800005070
        });

        assertTrue(firstDigest != R.digest(domain, second));
        assertEq(second.parentHash, firstDigest);
    }

    function testReleaseRefusalDigestAndReasonCodes() public {
        ValidationCheckHarness harness = new ValidationCheckHarness();
        assertEq(R.REFUSAL_BAD_SIGNATURE, 1);
        assertEq(R.REFUSAL_UNKNOWN_MANDATE, 2);
        assertEq(R.REFUSAL_BINDING_MISMATCH, 3);
        assertEq(R.REFUSAL_OPENING_MISMATCH, 4);
        assertEq(R.REFUSAL_FIELD_NOT_PERMITTED, 5);
        assertEq(R.REFUSAL_FIELD_SET_MISMATCH, 6);
        assertEq(R.REFUSAL_LIMIT_EXCEEDED, 7);
        assertEq(R.REFUSAL_FEE_MISMATCH, 8);
        assertEq(R.REFUSAL_RECIPIENT_MISMATCH, 9);
        assertEq(R.REFUSAL_TIMESTAMP_ORDER, 10);
        assertEq(R.REFUSAL_QUOTE_EXPIRED, 11);
        assertEq(R.REFUSAL_MANDATE_EXPIRED, 12);
        assertEq(R.REFUSAL_ORDER_RESERVED, 13);

        assertFalse(R.isValidReasonCode(0));
        assertFalse(R.isValidReasonCode(14));
        for (uint8 c = 1; c <= 13; ++c) {
            assertTrue(R.isValidReasonCode(c));
            harness.checkReasonCode(c);
        }
        vm.expectRevert(abi.encodeWithSelector(R.InvalidReasonCode.selector, uint8(0)));
        harness.checkReasonCode(0);
        vm.expectRevert(abi.encodeWithSelector(R.InvalidReasonCode.selector, uint8(14)));
        harness.checkReasonCode(14);

        bytes32 domain = R.domainSeparator(31337, FIXTURE_CONTRACT);
        R.ReleaseRefusalV2 memory refusal = R.ReleaseRefusalV2({
            taskId: keccak256("refusal-task"),
            releaseRequestHash: keccak256("refusal-request"),
            reasonCode: R.REFUSAL_BAD_SIGNATURE,
            refusedAt: 1800005015
        });
        bytes32 first = R.digest(domain, refusal);
        refusal.reasonCode = R.REFUSAL_ORDER_RESERVED;
        assertTrue(first != R.digest(domain, refusal), "changing reasonCode must change ReleaseRefusal digest");
    }

    function _checkCountersignedFixture(string memory path, string memory label, uint8 expectedFamily) private {
        string memory json = vm.readFile(path);
        bytes32 domain = _domain(json);

        R.MandateV2 memory mandate = _mandate(json);
        R.ReleaseReceiptV2 memory receipt = _receipt(json);
        R.ActionRecordV2 memory action = _action(json);
        R.CountersignV2 memory countersign = _countersign(json);

        R.EvidenceDigests memory d = R.EvidenceDigests({
            mandate: R.digest(domain, mandate),
            winningQuote: bytes32(0),
            acceptance: bytes32(0),
            releaseReceipt: R.digest(domain, receipt),
            actionRecord: R.digest(domain, action),
            countersign: R.digest(domain, countersign)
        });
        bytes32 bundleHash = R.evidenceBundleHash(mandate.taskId, d);

        assertEq(d.mandate, _expected(json, "mandate"), string.concat(label, " mandate"));
        assertEq(d.releaseReceipt, _expected(json, "releaseReceipt"), string.concat(label, " releaseReceipt"));
        assertEq(d.actionRecord, _expected(json, "actionRecord"), string.concat(label, " actionRecord"));
        assertEq(d.countersign, _expected(json, "countersign"), string.concat(label, " countersign"));
        assertEq(bundleHash, _expected(json, "evidenceBundleHash"), string.concat(label, " evidenceBundleHash"));

        assertEq(ECDSA.recover(d.mandate, _sig(json, "mandate")), _account(json, "institutionAuthority"));
        assertEq(ECDSA.recover(d.releaseReceipt, _sig(json, "releaseReceipt")), _account(json, "releaseAuthority"));
        assertEq(ECDSA.recover(d.actionRecord, _sig(json, "actionRecord")), _account(json, "agent"));
        assertEq(ECDSA.recover(d.countersign, _sig(json, "countersign")), _account(json, "officer"));

        assertEq(mandate.family, expectedFamily, string.concat(label, " family"));
        assertEq(mandate.humanRoleHash, R.humanRoleHash(vm.parseJsonString(json, ".openings.roleName")));
        assertEq(receipt.parentHash, d.mandate);
        assertEq(receipt.approvalHash, bytes32(0));
        assertEq(countersign.actionRecordHash, d.actionRecord);
        assertEq(
            countersign.registerEntryHash,
            R.registerEntryHash(
                vm.parseJsonString(json, ".openings.registerEntry.name"),
                vm.parseJsonString(json, ".openings.registerEntry.role"),
                vm.parseJsonString(json, ".openings.registerEntry.status"),
                uint64(vm.parseJsonUint(json, ".openings.registerEntry.asOfDate"))
            )
        );

        _checkCountersignedSubrecords(json, domain, label, mandate.taskId, d.mandate, receipt.releasedFieldsCommit);

        emit log_named_bytes32(string.concat(label, ".mandate"), d.mandate);
        emit log_named_bytes32(string.concat(label, ".releaseReceipt"), d.releaseReceipt);
        emit log_named_bytes32(string.concat(label, ".actionRecord"), d.actionRecord);
        emit log_named_bytes32(string.concat(label, ".countersign"), d.countersign);
        emit log_named_bytes32(string.concat(label, ".evidenceBundleHash"), bundleHash);
    }

    function _checkCountersignedSubrecords(
        string memory json,
        bytes32 domain,
        string memory label,
        bytes32 taskId,
        bytes32 mandateDigest,
        bytes32 releasedFieldsCommit
    ) private {
        R.ReleaseRequestV2 memory request = _request(json);
        R.DeliveryAckV2 memory ack = _ack(json);

        bytes32 requestDigest = R.digest(domain, request);
        bytes32 ackDigest = R.digest(domain, ack);

        assertEq(requestDigest, _expected(json, "releaseRequest"), string.concat(label, " releaseRequest"));
        assertEq(ackDigest, _expected(json, "deliveryAck"), string.concat(label, " deliveryAck"));

        assertEq(ECDSA.recover(requestDigest, _sig(json, "releaseRequest")), _account(json, "agent"));
        assertEq(ECDSA.recover(ackDigest, _sig(json, "deliveryAck")), _account(json, "agent"));

        assertEq(request.parentHash, mandateDigest);
        assertEq(request.requestedFieldsCommit, ack.releasedFieldsCommit);
        assertEq(releasedFieldsCommit, ack.releasedFieldsCommit);
        assertEq(R.deliveryId(taskId, requestDigest), ack.deliveryId);

        emit log_named_bytes32(string.concat(label, ".releaseRequest"), requestDigest);
        emit log_named_bytes32(string.concat(label, ".deliveryAck"), ackDigest);
    }

    function _mandate(string memory json) private pure returns (R.MandateV2 memory) {
        string memory p = ".records.mandate.message";
        return R.MandateV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            family: uint8(vm.parseJsonUint(json, string.concat(p, ".family"))),
            agent: vm.parseJsonAddress(json, string.concat(p, ".agent")),
            humanRoleHash: vm.parseJsonBytes32(json, string.concat(p, ".humanRoleHash")),
            maxFee: vm.parseJsonUint(json, string.concat(p, ".maxFee")),
            allowedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".allowedFieldsCommit")),
            maxItems: uint32(vm.parseJsonUint(json, string.concat(p, ".maxItems"))),
            maxItemsPerHour: uint32(vm.parseJsonUint(json, string.concat(p, ".maxItemsPerHour"))),
            countersignRequired: vm.parseJsonBool(json, string.concat(p, ".countersignRequired")),
            recordCommitment: vm.parseJsonBytes32(json, string.concat(p, ".recordCommitment")),
            issuedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".issuedAt"))),
            expiry: uint64(vm.parseJsonUint(json, string.concat(p, ".expiry")))
        });
    }

    function _quote(string memory json, string memory key) private pure returns (R.QuoteEnvelopeV2 memory) {
        string memory p = string.concat(".records.", key, ".message");
        return R.QuoteEnvelopeV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            mandateHash: vm.parseJsonBytes32(json, string.concat(p, ".mandateHash")),
            providerSigner: vm.parseJsonAddress(json, string.concat(p, ".providerSigner")),
            payoutRecipient: vm.parseJsonAddress(json, string.concat(p, ".payoutRecipient")),
            fee: vm.parseJsonUint(json, string.concat(p, ".fee")),
            requiredFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".requiredFieldsCommit")),
            requiredFieldCount: uint8(vm.parseJsonUint(json, string.concat(p, ".requiredFieldCount"))),
            quotedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".quotedAt"))),
            quoteExpiry: uint64(vm.parseJsonUint(json, string.concat(p, ".quoteExpiry")))
        });
    }

    function _acceptance(string memory json) private pure returns (R.OrderAcceptanceV2 memory) {
        string memory p = ".records.acceptance.message";
        return R.OrderAcceptanceV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            mandateHash: vm.parseJsonBytes32(json, string.concat(p, ".mandateHash")),
            selectedQuoteHash: vm.parseJsonBytes32(json, string.concat(p, ".selectedQuoteHash")),
            consideredQuotesRoot: vm.parseJsonBytes32(json, string.concat(p, ".consideredQuotesRoot")),
            agreedFee: vm.parseJsonUint(json, string.concat(p, ".agreedFee")),
            payoutRecipient: vm.parseJsonAddress(json, string.concat(p, ".payoutRecipient")),
            acceptedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".acceptedAt")))
        });
    }

    function _request(string memory json) private pure returns (R.ReleaseRequestV2 memory) {
        string memory p = ".records.releaseRequest.message";
        return R.ReleaseRequestV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            parentHash: vm.parseJsonBytes32(json, string.concat(p, ".parentHash")),
            requestedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".requestedFieldsCommit")),
            itemCount: uint32(vm.parseJsonUint(json, string.concat(p, ".itemCount"))),
            requestedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".requestedAt")))
        });
    }

    function _ack(string memory json) private pure returns (R.DeliveryAckV2 memory) {
        string memory p = ".records.deliveryAck.message";
        return R.DeliveryAckV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            deliveryId: vm.parseJsonBytes32(json, string.concat(p, ".deliveryId")),
            releaseRequestHash: vm.parseJsonBytes32(json, string.concat(p, ".releaseRequestHash")),
            releasedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".releasedFieldsCommit")),
            recordCommitment: vm.parseJsonBytes32(json, string.concat(p, ".recordCommitment")),
            ackedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".ackedAt")))
        });
    }

    function _receipt(string memory json) private pure returns (R.ReleaseReceiptV2 memory) {
        string memory p = ".records.releaseReceipt.message";
        return R.ReleaseReceiptV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            parentHash: vm.parseJsonBytes32(json, string.concat(p, ".parentHash")),
            releaseRequestHash: vm.parseJsonBytes32(json, string.concat(p, ".releaseRequestHash")),
            deliveryId: vm.parseJsonBytes32(json, string.concat(p, ".deliveryId")),
            deliveryAckHash: vm.parseJsonBytes32(json, string.concat(p, ".deliveryAckHash")),
            releasedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".releasedFieldsCommit")),
            approvalHash: vm.parseJsonBytes32(json, string.concat(p, ".approvalHash")),
            authorizedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".authorizedAt"))),
            releasedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".releasedAt")))
        });
    }

    function _action(string memory json) private pure returns (R.ActionRecordV2 memory) {
        string memory p = ".records.actionRecord.message";
        return R.ActionRecordV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            releaseReceiptHash: vm.parseJsonBytes32(json, string.concat(p, ".releaseReceiptHash")),
            outcomeCommit: vm.parseJsonBytes32(json, string.concat(p, ".outcomeCommit")),
            artifactHash: vm.parseJsonBytes32(json, string.concat(p, ".artifactHash")),
            checkCompleted: vm.parseJsonBool(json, string.concat(p, ".checkCompleted")),
            invoicedFee: vm.parseJsonUint(json, string.concat(p, ".invoicedFee")),
            payoutRecipient: vm.parseJsonAddress(json, string.concat(p, ".payoutRecipient")),
            completedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".completedAt")))
        });
    }

    function _countersign(string memory json) private pure returns (R.CountersignV2 memory) {
        string memory p = ".records.countersign.message";
        return R.CountersignV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            actionRecordHash: vm.parseJsonBytes32(json, string.concat(p, ".actionRecordHash")),
            registerEntryHash: vm.parseJsonBytes32(json, string.concat(p, ".registerEntryHash")),
            signedAt: uint64(vm.parseJsonUint(json, string.concat(p, ".signedAt")))
        });
    }

    function _domain(string memory json) private pure returns (bytes32) {
        uint256 chain = vm.parseJsonUint(json, ".domain.chainId");
        address target = vm.parseJsonAddress(json, ".domain.verifyingContract");
        assertEq(chain, 31337);
        assertEq(target, FIXTURE_CONTRACT);
        return R.domainSeparator(chain, target);
    }

    function _sig(string memory json, string memory key) private pure returns (bytes memory) {
        return vm.parseJsonBytes(json, string.concat(".records.", key, ".signature"));
    }

    function _expected(string memory json, string memory key) private pure returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(".expectedDigests.", key));
    }

    function _account(string memory json, string memory key) private pure returns (address) {
        return vm.parseJsonAddress(json, string.concat(".accounts.", key));
    }
}
