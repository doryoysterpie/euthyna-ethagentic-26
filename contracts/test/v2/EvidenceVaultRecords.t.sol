// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {CommonBase} from "forge-std/Base.sol";
import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EvidenceVaultRecords as R} from "../../src/v2/EvidenceVaultRecords.sol";

contract ValidationCheckHarness is CommonBase {
    function buildMandate(bytes32 domain, R.MandateV2 memory message) external pure returns (bytes32) {
        return R.buildMandate(domain, message);
    }

    function buildQuoteEnvelope(bytes32 domain, R.MandateV2 memory mandate, R.QuoteEnvelopeV2 memory message)
        external
        pure
        returns (bytes32)
    {
        return R.buildQuoteEnvelope(domain, mandate, message);
    }

    function buildOrderAcceptance(bytes32 domain, R.MandateV2 memory mandate, R.OrderAcceptanceV2 memory message)
        external
        pure
        returns (bytes32)
    {
        return R.buildOrderAcceptance(domain, mandate, message);
    }

    function buildActionRecord(bytes32 domain, R.MandateV2 memory mandate, R.ActionRecordV2 memory message)
        external
        pure
        returns (bytes32)
    {
        return R.buildActionRecord(domain, mandate, message);
    }

    function verifyReceiptChain(
        bytes32 domain,
        bytes32 requestParentHash,
        R.ReleaseReceiptV2[] memory receipts,
        bytes32 actionReleaseReceiptHash
    ) external pure returns (bytes32) {
        return R.verifyReceiptChain(domain, requestParentHash, receipts, actionReleaseReceiptHash);
    }

    function buildReleaseRefusal(bytes32 domain, R.ReleaseRefusalV2 memory message) external pure returns (bytes32) {
        return R.buildReleaseRefusal(domain, message);
    }

    function outcomeCommit(bytes32 taskId, bytes32 salt, uint8 verdictCode) external pure returns (bytes32) {
        return R.outcomeCommit(taskId, salt, verdictCode);
    }

    function parseUint256(string memory json, string memory path) public pure returns (uint256) {
        uint256 pos = _locateJsonToken(bytes(json), bytes(path));
        bytes memory raw = bytes(json);
        require(pos < raw.length, "missing json token");
        if (raw[pos] == '"') revert("string in integer field");
        require(raw[pos] >= "0" && raw[pos] <= "9", "non-integer token in integer field");
        uint256 cur = pos;
        while (
            cur < raw.length && raw[cur] != "," && raw[cur] != "}" && raw[cur] != "]" && raw[cur] != " "
                && raw[cur] != "\t" && raw[cur] != "\r" && raw[cur] != "\n"
        ) {
            require(raw[cur] >= "0" && raw[cur] <= "9", "non-integer token in integer field");
            ++cur;
        }
        return vm.parseJsonUint(json, path);
    }

    function parseUint8(string memory json, string memory path) external pure returns (uint8) {
        uint256 v = parseUint256(json, path);
        require(v <= type(uint8).max, "uint8 overflow");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(v);
    }

    function parseUint32(string memory json, string memory path) external pure returns (uint32) {
        uint256 v = parseUint256(json, path);
        require(v <= type(uint32).max, "uint32 overflow");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(v);
    }

    function parseUint64(string memory json, string memory path) external pure returns (uint64) {
        uint256 v = parseUint256(json, path);
        require(v <= type(uint64).max, "uint64 overflow");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(v);
    }

    function assertEnvelopeKeys(string memory json, string memory recordPath, string[] memory expectedMessageKeys)
        external
        pure
    {
        string[] memory wrapperKeys = vm.parseJsonKeys(json, recordPath);
        require(wrapperKeys.length == 2, "undeclared wrapper key");
        require(
            (_eq(wrapperKeys[0], "message") && _eq(wrapperKeys[1], "signature"))
                || (_eq(wrapperKeys[0], "signature") && _eq(wrapperKeys[1], "message")),
            "invalid wrapper keys"
        );
        string[] memory actual = vm.parseJsonKeys(json, string.concat(recordPath, ".message"));
        require(actual.length == expectedMessageKeys.length, "undeclared or missing message key");
        for (uint256 i; i < expectedMessageKeys.length; ++i) {
            bool found;
            for (uint256 j; j < actual.length; ++j) {
                if (_eq(actual[j], expectedMessageKeys[i])) {
                    found = true;
                    break;
                }
            }
            require(found, "missing expected message key");
        }
    }

    function assertExactKeys(string memory json, string memory objPath, string[] memory expectedKeys)
        public
        pure
    {
        string[] memory actual = vm.parseJsonKeys(json, objPath);
        require(actual.length == expectedKeys.length, "undeclared or missing key");
        for (uint256 i; i < expectedKeys.length; ++i) {
            bool found;
            for (uint256 j; j < actual.length; ++j) {
                if (_eq(actual[j], expectedKeys[i])) {
                    found = true;
                    break;
                }
            }
            require(found, "missing expected key");
        }
    }

    function serializeLineItems(string memory json, string memory arrayPath) external view returns (string memory) {
        uint256 count;
        while (vm.keyExistsJson(json, string.concat(arrayPath, "[", vm.toString(count), "]"))) {
            ++count;
        }
        bytes memory out = "[";
        for (uint256 idx; idx < count; ++idx) {
            if (idx > 0) out = abi.encodePacked(out, ",");
            string memory itemPath = string.concat(arrayPath, "[", vm.toString(idx), "]");
            string[] memory keys = _sortKeys(vm.parseJsonKeys(json, itemPath));
            out = abi.encodePacked(out, "{");
            for (uint256 k; k < keys.length; ++k) {
                if (k > 0) out = abi.encodePacked(out, ",");
                string memory valPath = string.concat(itemPath, ".", keys[k]);
                out = abi.encodePacked(out, '"', _jsonEscape(keys[k]), '":');
                if (_eq(keys[k], "quantity")) {
                    out = abi.encodePacked(out, vm.toString(parseUint256(json, valPath)));
                } else {
                    out = abi.encodePacked(out, '"', _jsonEscape(vm.parseJsonString(json, valPath)), '"');
                }
            }
            out = abi.encodePacked(out, "}");
        }
        return string(abi.encodePacked(out, "]"));
    }

    function _sortKeys(string[] memory keys) private pure returns (string[] memory) {
        for (uint256 i = 1; i < keys.length; ++i) {
            string memory key = keys[i];
            uint256 j = i;
            while (j > 0 && _gtBytes(bytes(keys[j - 1]), bytes(key))) {
                keys[j] = keys[j - 1];
                --j;
            }
            keys[j] = key;
        }
        return keys;
    }

    function _gtBytes(bytes memory a, bytes memory b) private pure returns (bool) {
        uint256 minLen = a.length < b.length ? a.length : b.length;
        for (uint256 i; i < minLen; ++i) {
            if (a[i] != b[i]) return uint8(a[i]) > uint8(b[i]);
        }
        return a.length > b.length;
    }

    function _jsonEscape(string memory s) private pure returns (string memory) {
        bytes memory raw = bytes(s);
        bytes memory out;
        bytes16 hexChars = "0123456789abcdef";
        for (uint256 i; i < raw.length; ++i) {
            bytes1 c = raw[i];
            if (c == '"') {
                out = abi.encodePacked(out, '\\"');
            } else if (c == "\\") {
                out = abi.encodePacked(out, "\\\\");
            } else if (c == 0x08) {
                out = abi.encodePacked(out, "\\b");
            } else if (c == 0x0c) {
                out = abi.encodePacked(out, "\\f");
            } else if (c == 0x0a) {
                out = abi.encodePacked(out, "\\n");
            } else if (c == 0x0d) {
                out = abi.encodePacked(out, "\\r");
            } else if (c == 0x09) {
                out = abi.encodePacked(out, "\\t");
            } else if (uint8(c) < 0x20) {
                uint8 v = uint8(c);
                out = abi.encodePacked(out, "\\u00", hexChars[v >> 4], hexChars[v & 0x0f]);
            } else {
                out = abi.encodePacked(out, c);
            }
        }
        return string(out);
    }

    function _locateJsonToken(bytes memory raw, bytes memory path) private pure returns (uint256 pos) {
        pos = _skipWs(raw, 0);
        uint256 p = 0;
        while (p < path.length) {
            if (path[p] == ".") {
                ++p;
                uint256 start = p;
                while (p < path.length && path[p] != "." && path[p] != "[") ++p;
                pos = _findObjectKey(raw, pos, _slice(path, start, p));
            } else if (path[p] == "[") {
                ++p;
                uint256 targetIdx;
                while (p < path.length && path[p] != "]") {
                    targetIdx = targetIdx * 10 + (uint8(path[p]) - 48);
                    ++p;
                }
                require(p < path.length && path[p] == "]", "bad path");
                ++p;
                pos = _findArrayElement(raw, pos, targetIdx);
            } else {
                revert("bad path");
            }
        }
        return _skipWs(raw, pos);
    }

    function _findObjectKey(bytes memory raw, uint256 pos, bytes memory targetKey) private pure returns (uint256) {
        pos = _skipWs(raw, pos);
        require(pos < raw.length && raw[pos] == "{", "expected json object");
        pos = _skipWs(raw, pos + 1);
        while (pos < raw.length && raw[pos] != "}") {
            (uint256 kEnd, bytes memory keyBytes) = _readJsonStringBytes(raw, pos);
            pos = _skipWs(raw, kEnd);
            require(pos < raw.length && raw[pos] == ":", "expected colon");
            pos = _skipWs(raw, pos + 1);
            if (keccak256(keyBytes) == keccak256(targetKey)) {
                return pos;
            }
            pos = _skipJsonValue(raw, pos);
            pos = _skipWs(raw, pos);
            if (pos < raw.length && raw[pos] == ",") {
                pos = _skipWs(raw, pos + 1);
            }
        }
        revert("missing json key");
    }

    function _findArrayElement(bytes memory raw, uint256 pos, uint256 targetIdx) private pure returns (uint256) {
        pos = _skipWs(raw, pos);
        require(pos < raw.length && raw[pos] == "[", "expected json array");
        pos = _skipWs(raw, pos + 1);
        for (uint256 i; i < targetIdx; ++i) {
            pos = _skipJsonValue(raw, pos);
            pos = _skipWs(raw, pos);
            require(pos < raw.length && raw[pos] == ",", "missing array element");
            pos = _skipWs(raw, pos + 1);
        }
        return pos;
    }

    function _readJsonStringBytes(bytes memory raw, uint256 pos) private pure returns (uint256 endPos, bytes memory unescaped) {
        require(pos < raw.length && raw[pos] == '"', "expected json string");
        ++pos;
        uint256 start = pos;
        while (pos < raw.length && raw[pos] != '"') {
            if (raw[pos] == "\\") ++pos;
            ++pos;
        }
        require(pos < raw.length && raw[pos] == '"', "unterminated string");
        return (pos + 1, _slice(raw, start, pos));
    }

    function _skipJsonValue(bytes memory raw, uint256 pos) private pure returns (uint256) {
        pos = _skipWs(raw, pos);
        bytes1 c = raw[pos];
        if (c == '"') {
            (uint256 endPos,) = _readJsonStringBytes(raw, pos);
            return endPos;
        }
        if (c == "{" || c == "[") {
            uint256 depth = 1;
            ++pos;
            while (pos < raw.length && depth > 0) {
                if (raw[pos] == '"') {
                    (pos,) = _readJsonStringBytes(raw, pos);
                    continue;
                }
                if (raw[pos] == "{" || raw[pos] == "[") ++depth;
                else if (raw[pos] == "}" || raw[pos] == "]") --depth;
                ++pos;
            }
            return pos;
        }
        while (
            pos < raw.length && raw[pos] != "," && raw[pos] != "}" && raw[pos] != "]" && raw[pos] != " "
                && raw[pos] != "\t" && raw[pos] != "\r" && raw[pos] != "\n"
        ) {
            ++pos;
        }
        return pos;
    }

    function _skipWs(bytes memory raw, uint256 pos) private pure returns (uint256) {
        while (pos < raw.length && (raw[pos] == " " || raw[pos] == "\t" || raw[pos] == "\r" || raw[pos] == "\n")) {
            ++pos;
        }
        return pos;
    }

    function _slice(bytes memory raw, uint256 start, uint256 end) private pure returns (bytes memory out) {
        out = new bytes(end - start);
        for (uint256 i; i < end - start; ++i) out[i] = raw[start + i];
    }

    function _eq(string memory a, string memory b) private pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}

contract EvidenceVaultRecordsTest is Test {
    address internal constant FIXTURE_CONTRACT = 0x5FbDB2315678afecb367f032d93F642f64180aa3;
    ValidationCheckHarness internal harness;

    function setUp() public {
        harness = new ValidationCheckHarness();
    }

    function testCheckedBuildersRefuseInvalidInputs() public {
        bytes32 domain = R.domainSeparator(31337, FIXTURE_CONTRACT);
        _checkRefusedMandateAndActionCases(domain);
        _checkRefusedCrossTaskAndWrongFamilyCases(domain);
        _checkRefusedReasonAndVerdictCases(domain);
    }

    function _checkRefusedMandateAndActionCases(bytes32 domain) private {
        string memory screenJson = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        R.MandateV2 memory screenMandate = _mandate(screenJson);
        R.ActionRecordV2 memory screenAction = _action(screenJson);

        R.MandateV2 memory bad = _mandate(screenJson);
        bad.family = 0;
        vm.expectRevert(abi.encodeWithSelector(R.InvalidFamily.selector, uint8(0)));
        harness.buildMandate(domain, bad);

        bad.family = 4;
        vm.expectRevert(abi.encodeWithSelector(R.InvalidFamily.selector, uint8(4)));
        harness.buildMandate(domain, bad);

        bad = _mandate(screenJson);
        bad.maxFee = 1;
        vm.expectRevert(abi.encodeWithSelector(R.NonZeroFeeForFamily.selector, R.FAMILY_SCREENING));
        harness.buildMandate(domain, bad);

        R.ActionRecordV2 memory badAction = _action(screenJson);
        badAction.invoicedFee = 1;
        vm.expectRevert(abi.encodeWithSelector(R.NonZeroFeeForFamily.selector, R.FAMILY_SCREENING));
        harness.buildActionRecord(domain, screenMandate, badAction);

        badAction = _action(screenJson);
        badAction.payoutRecipient = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(R.NonZeroRecipientForFamily.selector, R.FAMILY_SCREENING));
        harness.buildActionRecord(domain, screenMandate, badAction);

        badAction = _action(screenJson);
        badAction.artifactHash = keccak256("unexpected-draft");
        vm.expectRevert(abi.encodeWithSelector(R.NonZeroArtifactHashForFamily.selector, R.FAMILY_SCREENING));
        harness.buildActionRecord(domain, screenMandate, badAction);

        assertTrue(harness.buildActionRecord(domain, screenMandate, screenAction) != bytes32(0));

        string memory orderJson = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        R.MandateV2 memory orderMandate = _mandate(orderJson);
        badAction = _action(orderJson);
        badAction.artifactHash = keccak256("unexpected-draft");
        vm.expectRevert(abi.encodeWithSelector(R.NonZeroArtifactHashForFamily.selector, R.FAMILY_PURCHASING));
        harness.buildActionRecord(domain, orderMandate, badAction);

    }

    function _checkRefusedCrossTaskAndWrongFamilyCases(bytes32 domain) private {
        string memory orderJson = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        string memory screenJson = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        string memory reportJson = vm.readFile("../packages/shared/fixtures/v2/report-1.bundle.json");
        R.MandateV2 memory orderMandate = _mandate(orderJson);
        R.MandateV2 memory screenMandate = _mandate(screenJson);
        R.MandateV2 memory reportMandate = _mandate(reportJson);
        R.ActionRecordV2 memory screenAction = _action(screenJson);

        vm.expectRevert(abi.encodeWithSelector(R.TaskIdMismatch.selector, orderMandate.taskId, screenAction.taskId));
        harness.buildActionRecord(domain, orderMandate, screenAction);

        R.QuoteEnvelopeV2 memory alpha = _quote(orderJson, "alpha");
        alpha.taskId = screenMandate.taskId;
        vm.expectRevert(abi.encodeWithSelector(R.UnexpectedFamily.selector, R.FAMILY_PURCHASING, R.FAMILY_SCREENING));
        harness.buildQuoteEnvelope(domain, screenMandate, alpha);

        alpha.taskId = reportMandate.taskId;
        vm.expectRevert(abi.encodeWithSelector(R.UnexpectedFamily.selector, R.FAMILY_PURCHASING, R.FAMILY_REPORTING));
        harness.buildQuoteEnvelope(domain, reportMandate, alpha);

        alpha.taskId = screenMandate.taskId;
        vm.expectRevert(abi.encodeWithSelector(R.TaskIdMismatch.selector, orderMandate.taskId, screenMandate.taskId));
        harness.buildQuoteEnvelope(domain, orderMandate, alpha);

        R.OrderAcceptanceV2 memory acc = _acceptance(orderJson);
        acc.taskId = screenMandate.taskId;
        vm.expectRevert(abi.encodeWithSelector(R.UnexpectedFamily.selector, R.FAMILY_PURCHASING, R.FAMILY_SCREENING));
        harness.buildOrderAcceptance(domain, screenMandate, acc);

        acc.taskId = reportMandate.taskId;
        vm.expectRevert(abi.encodeWithSelector(R.UnexpectedFamily.selector, R.FAMILY_PURCHASING, R.FAMILY_REPORTING));
        harness.buildOrderAcceptance(domain, reportMandate, acc);

        acc.taskId = screenMandate.taskId;
        vm.expectRevert(abi.encodeWithSelector(R.TaskIdMismatch.selector, orderMandate.taskId, screenMandate.taskId));
        harness.buildOrderAcceptance(domain, orderMandate, acc);
    }

    function _checkRefusedReasonAndVerdictCases(bytes32 domain) private {
        string memory screenJson = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        bytes32 taskId = _mandate(screenJson).taskId;

        R.ReleaseRefusalV2 memory refusal = R.ReleaseRefusalV2({
            taskId: taskId,
            releaseRequestHash: _expected(screenJson, "releaseRequest"),
            reasonCode: 0,
            refusedAt: 1800005015
        });
        vm.expectRevert(abi.encodeWithSelector(R.InvalidReasonCode.selector, uint8(0)));
        harness.buildReleaseRefusal(domain, refusal);

        refusal.reasonCode = 14;
        vm.expectRevert(abi.encodeWithSelector(R.InvalidReasonCode.selector, uint8(14)));
        harness.buildReleaseRefusal(domain, refusal);

        for (uint8 c = 1; c <= 13; ++c) {
            refusal.reasonCode = c;
            assertTrue(harness.buildReleaseRefusal(domain, refusal) != bytes32(0));
        }

        for (uint8 v = 1; v <= 5; ++v) {
            assertTrue(harness.outcomeCommit(taskId, bytes32(uint256(1)), v) != bytes32(0));
        }
        vm.expectRevert(abi.encodeWithSelector(R.InvalidVerdictCode.selector, uint8(0)));
        harness.outcomeCommit(taskId, bytes32(uint256(1)), 0);
        vm.expectRevert(abi.encodeWithSelector(R.InvalidVerdictCode.selector, uint8(6)));
        harness.outcomeCommit(taskId, bytes32(uint256(1)), 6);
    }

    function testFoundryReaderRefusesOutOfRangeIntegers() public {
        string memory overflowJson =
            '{"family":256,"itemCount":4294967296,"issuedAt":18446744073709551616,"ok8":255,"ok32":4294967295,"ok64":18446744073709551615}';
        assertEq(harness.parseUint8(overflowJson, ".ok8"), type(uint8).max);
        assertEq(harness.parseUint32(overflowJson, ".ok32"), type(uint32).max);
        assertEq(harness.parseUint64(overflowJson, ".ok64"), type(uint64).max);

        vm.expectRevert("uint8 overflow");
        harness.parseUint8(overflowJson, ".family");

        vm.expectRevert("uint32 overflow");
        harness.parseUint32(overflowJson, ".itemCount");

        vm.expectRevert("uint64 overflow");
        harness.parseUint64(overflowJson, ".issuedAt");

        string memory quotedJson =
            '{"family":"1","signedAt":"1800005060","maxFee":"0","quotedHex":"0x7b","bytes32Form42":"0x000000000000000000000000000000000000000000000000000000000000002a"}';
        vm.expectRevert("string in integer field");
        harness.parseUint8(quotedJson, ".family");

        vm.expectRevert("string in integer field");
        harness.parseUint64(quotedJson, ".signedAt");

        vm.expectRevert("string in integer field");
        harness.parseUint256(quotedJson, ".maxFee");

        vm.expectRevert("string in integer field");
        harness.parseUint256(quotedJson, ".quotedHex");

        vm.expectRevert("string in integer field");
        harness.parseUint256(quotedJson, ".bytes32Form42");
    }

    function testRefusesUndeclaredKeyOnSignedEnvelope() public {
        string memory orderJson = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        harness.assertEnvelopeKeys(orderJson, ".records.mandate", _mandateKeys());

        string memory badWrapper =
            '{"records":{"mandate":{"message":{"taskId":"0x01","family":1,"agent":"0x0000000000000000000000000000000000000001","humanRoleHash":"0x01","maxFee":0,"allowedFieldsCommit":"0x01","maxItems":1,"maxItemsPerHour":1,"countersignRequired":false,"recordCommitment":"0x01","issuedAt":1,"expiry":2},"signature":"0x01","extra":true}}}';
        vm.expectRevert("undeclared wrapper key");
        harness.assertEnvelopeKeys(badWrapper, ".records.mandate", _mandateKeys());

        string memory badMessage =
            '{"records":{"mandate":{"message":{"taskId":"0x01","family":1,"agent":"0x0000000000000000000000000000000000000001","humanRoleHash":"0x01","maxFee":0,"allowedFieldsCommit":"0x01","maxItems":1,"maxItemsPerHour":1,"countersignRequired":false,"recordCommitment":"0x01","issuedAt":1,"expiry":2,"bogus":9},"signature":"0x01"}}}';
        vm.expectRevert("undeclared or missing message key");
        harness.assertEnvelopeKeys(badMessage, ".records.mandate", _mandateKeys());

        string memory extraRecordJson =
            '{"records":{"mandate":{},"releaseRequest":{},"deliveryAck":{},"releaseReceipt":{},"actionRecord":{},"countersign":{},"releaseReceipt2":{}}}';
        vm.expectRevert("undeclared or missing key");
        harness.assertExactKeys(extraRecordJson, ".records", _countersignedRecordsKeys());

        string memory badOpeningJson =
            '{"openings":{"releaseRequest":{"requestedNames":["account_id"],"quoteFieldsSalt":"0x01","requestFieldsSalt":"0x02"}}}';
        vm.expectRevert("undeclared or missing key");
        harness.assertExactKeys(badOpeningJson, ".openings.releaseRequest", _requestOpeningKeys());
    }

    function testOrder1DigestAgreementAndLinks() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        _assertOrderEnvelopeKeys(json);
        bytes32 domain = _domain(json);

        R.MandateV2 memory mandate = _mandate(json);
        R.QuoteEnvelopeV2 memory beta = _quote(json, "beta");
        R.OrderAcceptanceV2 memory acceptance = _acceptance(json);
        R.ReleaseReceiptV2 memory receipt = _receipt(json);
        R.ActionRecordV2 memory action = _action(json);

        R.EvidenceDigests memory d = R.EvidenceDigests({
            mandate: R.buildMandate(domain, mandate),
            winningQuote: R.buildQuoteEnvelope(domain, mandate, beta),
            acceptance: R.buildOrderAcceptance(domain, mandate, acceptance),
            releaseReceipt: R.buildReleaseReceipt(domain, receipt),
            actionRecord: R.buildActionRecord(domain, mandate, action),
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

        _checkOrder1Subrecords(
            json, domain, mandate, d.winningQuote, beta.requiredFieldsCommit, acceptance.consideredQuotesRoot
        );
    }

    function _checkOrder1Subrecords(
        string memory json,
        bytes32 domain,
        R.MandateV2 memory mandate,
        bytes32 betaDigest,
        bytes32 requiredFieldsCommit,
        bytes32 expectedQuotesRoot
    ) private view {
        bytes32 alphaDigest = R.buildQuoteEnvelope(domain, mandate, _quote(json, "alpha"));
        bytes32 requestDigest = R.buildReleaseRequest(domain, _request(json));
        bytes32 ackDigest = R.buildDeliveryAck(domain, _ack(json));

        assertEq(alphaDigest, _expected(json, "alpha"), "order-1 alpha");
        assertEq(requestDigest, _expected(json, "releaseRequest"), "order-1 releaseRequest");
        assertEq(ackDigest, _expected(json, "deliveryAck"), "order-1 deliveryAck");

        assertEq(ECDSA.recover(alphaDigest, _sig(json, "alpha")), _account(json, "alphaSigner"));
        assertEq(ECDSA.recover(requestDigest, _sig(json, "releaseRequest")), _account(json, "agent"));
        assertEq(ECDSA.recover(ackDigest, _sig(json, "deliveryAck")), _account(json, "betaSigner"));

        assertEq(_request(json).requestedFieldsCommit, requiredFieldsCommit, "order-1 requestedFieldsCommit");
        assertEq(_ack(json).releasedFieldsCommit, requiredFieldsCommit, "order-1 ack releasedFieldsCommit");

        bytes32[] memory quotes = new bytes32[](2);
        quotes[0] = alphaDigest;
        quotes[1] = betaDigest;
        assertEq(R.consideredQuotesRoot(quotes), expectedQuotesRoot, "order-1 quotes root");
        assertEq(R.deliveryId(mandate.taskId, requestDigest), _ack(json).deliveryId, "order-1 deliveryId");
    }

    function testScreen1DigestAgreementAndLinks() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        _checkCountersignedFixture(json, "screen-1", R.FAMILY_SCREENING);
        R.MandateV2 memory mandate = _mandate(json);
        R.ReleaseRequestV2 memory request = _request(json);
        assertEq(mandate.maxItems, 1, "screen-1 maxItems");
        assertEq(mandate.maxItemsPerHour, 1, "screen-1 maxItemsPerHour");
        assertEq(request.itemCount, 1, "screen-1 itemCount");
    }

    function testReport1DigestAgreementAndLinks() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/report-1.bundle.json");
        _checkCountersignedFixture(json, "report-1", R.FAMILY_REPORTING);
        R.MandateV2 memory mandate = _mandate(json);
        R.ReleaseRequestV2 memory request = _request(json);
        assertEq(mandate.maxItems, 1, "report-1 maxItems");
        assertEq(mandate.maxItemsPerHour, 1, "report-1 maxItemsPerHour");
        assertEq(request.itemCount, 1, "report-1 itemCount");
    }

    function testCommitmentsRecomputedFromOpenings() public view {
        _verifyOrder1Commitments();
        _verifyScreen1Commitments();
        _verifyReport1Commitments();
    }

    function _verifyOrder1Commitments() private view {
        string memory bundle = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        string memory inputs = vm.readFile("../packages/shared/fixtures/v2/order-1.test-inputs.json");
        R.MandateV2 memory mandate = _mandate(bundle);
        R.DeliveryAckV2 memory ack = _ack(bundle);
        R.ActionRecordV2 memory action = _action(bundle);
        R.QuoteEnvelopeV2 memory alpha = _quote(bundle, "alpha");
        R.QuoteEnvelopeV2 memory beta = _quote(bundle, "beta");

        string[9] memory names = [
            "customer_name",
            "customer_account_no",
            "po_number",
            "invoice_amount",
            "line_items",
            "internal_risk_note",
            "vendor_name",
            "vendor_id",
            "payee_account_ref"
        ];
        bytes32[] memory leaves = new bytes32[](9);
        for (uint8 i; i < 9; ++i) {
            string memory val = i == 4
                ? harness.serializeLineItems(inputs, ".invoice.line_items")
                : vm.parseJsonString(inputs, string.concat(".invoice.", names[i]));
            bytes32 salt = vm.parseJsonBytes32(inputs, string.concat(".fieldValueSalts.", names[i]));
            leaves[i] = R.fieldLeaf(mandate.taskId, i, names[i], salt, val);
        }
        assertEq(
            harness.serializeLineItems(
                '{"items":[{"unit_price":"42.00","quantity":10,"description":"Cedar \\\"plank\\\" \\\\ A\\nB"},{"item":"Oak","quantity":2}]}',
                ".items"
            ),
            '[{"description":"Cedar \\\"plank\\\" \\\\ A\\nB","quantity":10,"unit_price":"42.00"},{"item":"Oak","quantity":2}]',
            "line_items escaping and multi-item serialization"
        );
        bytes32 rec = R.recordCommitment(mandate.taskId, leaves);
        assertEq(rec, mandate.recordCommitment, "order-1 recordCommitment");
        assertEq(rec, ack.recordCommitment, "order-1 ack recordCommitment");

        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.mandate.mandatePolicySalt"), '["payee_account_ref","vendor_id"]'
            ),
            mandate.allowedFieldsCommit,
            "order-1 allowedFieldsCommit"
        );
        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.alpha.quoteFieldsSalt"),
                '["customer_account_no","customer_name","internal_risk_note","invoice_amount","line_items","payee_account_ref","po_number","vendor_id","vendor_name"]'
            ),
            alpha.requiredFieldsCommit,
            "order-1 alpha requiredFieldsCommit"
        );
        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.beta.quoteFieldsSalt"), '["payee_account_ref","vendor_id"]'
            ),
            beta.requiredFieldsCommit,
            "order-1 beta requiredFieldsCommit"
        );
        assertEq(
            R.outcomeCommit(
                mandate.taskId,
                vm.parseJsonBytes32(bundle, ".openings.result.resultOutcomeSalt"),
                harness.parseUint8(bundle, ".openings.result.verdictCode")
            ),
            action.outcomeCommit,
            "order-1 outcomeCommit"
        );
    }

    function _verifyScreen1Commitments() private view {
        string memory bundle = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        string memory inputs = vm.readFile("../packages/shared/fixtures/v2/screen-1.test-inputs.json");
        R.MandateV2 memory mandate = _mandate(bundle);
        R.DeliveryAckV2 memory ack = _ack(bundle);
        R.ActionRecordV2 memory action = _action(bundle);
        R.ReleaseRequestV2 memory request = _request(bundle);

        string[7] memory names = [
            "account_id",
            "holder_name",
            "holder_kyc_tier",
            "balance",
            "withdrawal_amount",
            "destination_ref",
            "internal_risk_note"
        ];
        bytes32[] memory leaves = new bytes32[](7);
        for (uint8 i; i < 7; ++i) {
            string memory val = vm.parseJsonString(inputs, string.concat(".withdrawal.", names[i]));
            bytes32 salt = vm.parseJsonBytes32(inputs, string.concat(".fieldValueSalts.", names[i]));
            leaves[i] = R.fieldLeaf(mandate.taskId, i, names[i], salt, val);
        }
        bytes32 rec = R.recordCommitment(mandate.taskId, leaves);
        assertEq(rec, mandate.recordCommitment, "screen-1 recordCommitment");
        assertEq(rec, ack.recordCommitment, "screen-1 ack recordCommitment");

        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.mandate.mandatePolicySalt"),
                '["account_id","destination_ref","withdrawal_amount"]'
            ),
            mandate.allowedFieldsCommit,
            "screen-1 allowedFieldsCommit"
        );
        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.releaseRequest.quoteFieldsSalt"),
                '["account_id","destination_ref","withdrawal_amount"]'
            ),
            request.requestedFieldsCommit,
            "screen-1 requestedFieldsCommit"
        );
        assertEq(
            R.outcomeCommit(
                mandate.taskId,
                vm.parseJsonBytes32(bundle, ".openings.result.resultOutcomeSalt"),
                harness.parseUint8(bundle, ".openings.result.verdictCode")
            ),
            action.outcomeCommit,
            "screen-1 outcomeCommit"
        );
    }

    function _verifyReport1Commitments() private view {
        string memory bundle = vm.readFile("../packages/shared/fixtures/v2/report-1.bundle.json");
        string memory inputs = vm.readFile("../packages/shared/fixtures/v2/report-1.test-inputs.json");
        R.MandateV2 memory mandate = _mandate(bundle);
        R.DeliveryAckV2 memory ack = _ack(bundle);
        R.ActionRecordV2 memory action = _action(bundle);
        R.ReleaseRequestV2 memory request = _request(bundle);

        string[6] memory names =
            ["txn_id", "txn_amount", "payer_name", "counterparty_ref", "flag_reason", "internal_risk_note"];
        bytes32[] memory leaves = new bytes32[](6);
        for (uint8 i; i < 6; ++i) {
            string memory val = vm.parseJsonString(inputs, string.concat(".transaction.", names[i]));
            bytes32 salt = vm.parseJsonBytes32(inputs, string.concat(".fieldValueSalts.", names[i]));
            leaves[i] = R.fieldLeaf(mandate.taskId, i, names[i], salt, val);
        }
        bytes32 rec = R.recordCommitment(mandate.taskId, leaves);
        assertEq(rec, mandate.recordCommitment, "report-1 recordCommitment");
        assertEq(rec, ack.recordCommitment, "report-1 ack recordCommitment");

        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.mandate.mandatePolicySalt"),
                '["counterparty_ref","flag_reason","txn_amount","txn_id"]'
            ),
            mandate.allowedFieldsCommit,
            "report-1 allowedFieldsCommit"
        );
        assertEq(
            R.commitFieldSet(
                vm.parseJsonBytes32(bundle, ".openings.releaseRequest.quoteFieldsSalt"),
                '["counterparty_ref","flag_reason","txn_amount","txn_id"]'
            ),
            request.requestedFieldsCommit,
            "report-1 requestedFieldsCommit"
        );
        assertEq(
            R.outcomeCommit(
                mandate.taskId,
                vm.parseJsonBytes32(bundle, ".openings.result.resultOutcomeSalt"),
                harness.parseUint8(bundle, ".openings.result.verdictCode")
            ),
            action.outcomeCommit,
            "report-1 outcomeCommit"
        );
        assertEq(
            action.artifactHash, keccak256(bytes(vm.parseJsonString(inputs, ".draft"))), "report-1 draft artifactHash"
        );
    }

    function testPinnedAuxiliaryVectors() public view {
        string memory screenJson = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        bytes32 domain = _domain(screenJson);
        bytes32 taskId = _mandate(screenJson).taskId;
        bytes32 requestHash = _expected(screenJson, "releaseRequest");

        R.ReleaseApprovalV2 memory approval = R.ReleaseApprovalV2({
            taskId: taskId, releaseRequestHash: requestHash, approvedItems: 70000, approvedAt: 1800005015
        });
        bytes32 approvalDigest = R.buildReleaseApproval(domain, approval);
        assertEq(
            approvalDigest,
            0xf2ef2a49990e0bc26ed9a464a32e385e3aa8ec1d9a937c112f110c4652d4affc,
            "pinned ReleaseApproval digest"
        );
        bytes memory approvalSig =
            hex"1a8a952605424c11006798e51d84ac696330826e416b5cbd1a539e6c9785702247d13e69a4a2b87dff940045f445f89ebdb3976cbc3dbd68c9a5e96b66623d8a1c";
        assertEq(ECDSA.recover(approvalDigest, approvalSig), _account(screenJson, "officer"));

        R.ReleaseRefusalV2 memory refusal = R.ReleaseRefusalV2({
            taskId: taskId,
            releaseRequestHash: requestHash,
            reasonCode: R.REFUSAL_LIMIT_EXCEEDED,
            refusedAt: 5000000000
        });
        bytes32 refusalDigest = R.buildReleaseRefusal(domain, refusal);
        assertEq(
            refusalDigest,
            0x0e17a2a6fefd648c66f43e858d0a79746124b4cf2d6c3c37e941ff18fcc29293,
            "pinned ReleaseRefusal digest"
        );
        bytes memory refusalSig =
            hex"c37c371a155b8c4e36b077440308fbf1efbe96b18201f42ec73b0b68a49fc6986f7cec1c5779df5f5fbe3d73b86c85c09651dc83316d6c905e2911586bd6ec981c";
        assertEq(ECDSA.recover(refusalDigest, refusalSig), _account(screenJson, "releaseAuthority"));
    }

    function testSubstitutedDeliveryAckFailsReceiptLink() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        bytes32 domain = _domain(json);
        R.DeliveryAckV2 memory ack = _ack(json);
        R.ReleaseReceiptV2 memory receipt = _receipt(json);

        assertEq(R.buildDeliveryAck(domain, ack), receipt.deliveryAckHash);
        ack.ackedAt += 1;
        assertTrue(R.buildDeliveryAck(domain, ack) != receipt.deliveryAckHash, "substituted DeliveryAck must fail link");
    }

    function testSubstitutedLosingQuoteFailsConsideredQuotesRoot() public view {
        string memory json = vm.readFile("../packages/shared/fixtures/v2/order-1.bundle.json");
        bytes32 domain = _domain(json);
        R.QuoteEnvelopeV2 memory alpha = _quote(json, "alpha");
        R.QuoteEnvelopeV2 memory beta = _quote(json, "beta");
        R.OrderAcceptanceV2 memory acceptance = _acceptance(json);

        R.MandateV2 memory mandate = _mandate(json);
        bytes32[] memory quotes = new bytes32[](2);
        quotes[0] = R.buildQuoteEnvelope(domain, mandate, alpha);
        quotes[1] = R.buildQuoteEnvelope(domain, mandate, beta);
        assertEq(R.consideredQuotesRoot(quotes), acceptance.consideredQuotesRoot);

        alpha.fee += 1;
        quotes[0] = R.buildQuoteEnvelope(domain, mandate, alpha);
        assertTrue(
            R.consideredQuotesRoot(quotes) != acceptance.consideredQuotesRoot,
            "substituted losing quote must fail root"
        );
    }

    function testSubstitutedCountersignFailsActionRecordLink() public view {
        string[2] memory paths = [
            "../packages/shared/fixtures/v2/screen-1.bundle.json",
            "../packages/shared/fixtures/v2/report-1.bundle.json"
        ];
        for (uint256 i; i < paths.length; ++i) {
            string memory json = vm.readFile(paths[i]);
            bytes32 domain = _domain(json);
            R.MandateV2 memory mandate = _mandate(json);
            R.ActionRecordV2 memory action = _action(json);
            R.CountersignV2 memory countersign = _countersign(json);

            bytes32 actionDigest = R.buildActionRecord(domain, mandate, action);
            assertEq(countersign.actionRecordHash, actionDigest);
            countersign.actionRecordHash = keccak256(abi.encode(actionDigest));
            assertTrue(
                countersign.actionRecordHash != actionDigest, "substituted Countersign must fail actionRecordHash"
            );
            assertTrue(
                R.buildCountersign(domain, countersign) != _expected(json, "countersign"),
                "substituted Countersign digest must change"
            );
        }
    }

    function testReleaseApprovalAndMultiReceiptParentChain() public {
        string memory screenJson = vm.readFile("../packages/shared/fixtures/v2/screen-1.bundle.json");
        bytes32 domain = _domain(screenJson);
        bytes32 taskId = _mandate(screenJson).taskId;
        bytes32 mandateHash = _expected(screenJson, "mandate");
        bytes32 requestHash = _expected(screenJson, "releaseRequest");

        bytes32 approvalDigest = R.buildReleaseApproval(
            domain,
            R.ReleaseApprovalV2({
                taskId: taskId, releaseRequestHash: requestHash, approvedItems: 1, approvedAt: 1800005015
            })
        );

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
        bytes32 firstDigest = R.buildReleaseReceipt(domain, first);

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
        bytes32 secondDigest = R.buildReleaseReceipt(domain, second);

        _checkReceiptChainValidation(domain, mandateHash, first, second, firstDigest, secondDigest);

        R.EvidenceDigests memory digests = R.EvidenceDigests({
            mandate: mandateHash,
            winningQuote: bytes32(0),
            acceptance: bytes32(0),
            releaseReceipt: secondDigest,
            actionRecord: _expected(screenJson, "actionRecord"),
            countersign: _expected(screenJson, "countersign")
        });
        bytes32 bundleWithLast = R.evidenceBundleHash(taskId, digests);
        digests.releaseReceipt = firstDigest;
        bytes32 bundleWithFirst = R.evidenceBundleHash(taskId, digests);
        assertTrue(bundleWithLast != bundleWithFirst, "multi-receipt bundle must use last receipt");
    }

    function _checkReceiptChainValidation(
        bytes32 domain,
        bytes32 mandateHash,
        R.ReleaseReceiptV2 memory first,
        R.ReleaseReceiptV2 memory second,
        bytes32 firstDigest,
        bytes32 secondDigest
    ) private {
        R.ReleaseReceiptV2[] memory chain = new R.ReleaseReceiptV2[](2);
        chain[0] = first;
        chain[1] = second;
        assertEq(harness.verifyReceiptChain(domain, mandateHash, chain, secondDigest), secondDigest);

        R.ReleaseReceiptV2[] memory reversed = new R.ReleaseReceiptV2[](2);
        reversed[0] = second;
        reversed[1] = first;
        vm.expectRevert(abi.encodeWithSelector(R.ReceiptChainLinkMismatch.selector, uint256(0), mandateHash, firstDigest));
        harness.verifyReceiptChain(domain, mandateHash, reversed, secondDigest);

        vm.expectRevert(abi.encodeWithSelector(R.FinalReceiptMismatch.selector, firstDigest, secondDigest));
        harness.verifyReceiptChain(domain, mandateHash, chain, firstDigest);

        R.ReleaseReceiptV2[] memory brokenLater = new R.ReleaseReceiptV2[](2);
        brokenLater[0] = first;
        brokenLater[1] = second;
        brokenLater[1].parentHash = mandateHash;
        bytes32 brokenLaterDigest = R.buildReleaseReceipt(domain, brokenLater[1]);
        vm.expectRevert(abi.encodeWithSelector(R.ReceiptChainLinkMismatch.selector, uint256(1), firstDigest, mandateHash));
        harness.verifyReceiptChain(domain, mandateHash, brokenLater, brokenLaterDigest);

        vm.expectRevert(abi.encodeWithSelector(R.EmptyReceiptChain.selector));
        harness.verifyReceiptChain(domain, mandateHash, new R.ReleaseReceiptV2[](0), secondDigest);
    }

    function _checkCountersignedFixture(string memory json, string memory label, uint8 expectedFamily) private view {
        _assertCountersignedEnvelopeKeys(json);
        bytes32 domain = _domain(json);

        R.MandateV2 memory mandate = _mandate(json);
        R.ReleaseReceiptV2 memory receipt = _receipt(json);
        R.ActionRecordV2 memory action = _action(json);
        R.CountersignV2 memory countersign = _countersign(json);

        R.EvidenceDigests memory d = R.EvidenceDigests({
            mandate: R.buildMandate(domain, mandate),
            winningQuote: bytes32(0),
            acceptance: bytes32(0),
            releaseReceipt: R.buildReleaseReceipt(domain, receipt),
            actionRecord: R.buildActionRecord(domain, mandate, action),
            countersign: R.buildCountersign(domain, countersign)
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
        assertEq(countersign.registerEntryHash, _expectedRegisterEntryHash(json));

        _checkCountersignedSubrecords(json, domain, label, mandate.taskId, d.mandate, receipt.releasedFieldsCommit);
    }

    function _expectedRegisterEntryHash(string memory json) private view returns (bytes32) {
        return R.registerEntryHash(
            vm.parseJsonString(json, ".openings.registerEntry.name"),
            vm.parseJsonString(json, ".openings.registerEntry.role"),
            vm.parseJsonString(json, ".openings.registerEntry.status"),
            harness.parseUint64(json, ".openings.registerEntry.asOfDate")
        );
    }

    function _checkCountersignedSubrecords(
        string memory json,
        bytes32 domain,
        string memory label,
        bytes32 taskId,
        bytes32 mandateDigest,
        bytes32 releasedFieldsCommit
    ) private view {
        R.ReleaseRequestV2 memory request = _request(json);
        R.DeliveryAckV2 memory ack = _ack(json);

        bytes32 requestDigest = R.buildReleaseRequest(domain, request);
        bytes32 ackDigest = R.buildDeliveryAck(domain, ack);

        assertEq(requestDigest, _expected(json, "releaseRequest"), string.concat(label, " releaseRequest"));
        assertEq(ackDigest, _expected(json, "deliveryAck"), string.concat(label, " deliveryAck"));

        assertEq(ECDSA.recover(requestDigest, _sig(json, "releaseRequest")), _account(json, "agent"));
        assertEq(ECDSA.recover(ackDigest, _sig(json, "deliveryAck")), _account(json, "agent"));

        assertEq(request.parentHash, mandateDigest);
        assertEq(request.requestedFieldsCommit, ack.releasedFieldsCommit);
        assertEq(releasedFieldsCommit, ack.releasedFieldsCommit);
        assertEq(R.deliveryId(taskId, requestDigest), ack.deliveryId);
    }

    function _mandate(string memory json) private view returns (R.MandateV2 memory) {
        string memory p = ".records.mandate.message";
        return R.MandateV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            family: harness.parseUint8(json, string.concat(p, ".family")),
            agent: vm.parseJsonAddress(json, string.concat(p, ".agent")),
            humanRoleHash: vm.parseJsonBytes32(json, string.concat(p, ".humanRoleHash")),
            maxFee: harness.parseUint256(json, string.concat(p, ".maxFee")),
            allowedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".allowedFieldsCommit")),
            maxItems: harness.parseUint32(json, string.concat(p, ".maxItems")),
            maxItemsPerHour: harness.parseUint32(json, string.concat(p, ".maxItemsPerHour")),
            countersignRequired: vm.parseJsonBool(json, string.concat(p, ".countersignRequired")),
            recordCommitment: vm.parseJsonBytes32(json, string.concat(p, ".recordCommitment")),
            issuedAt: harness.parseUint64(json, string.concat(p, ".issuedAt")),
            expiry: harness.parseUint64(json, string.concat(p, ".expiry"))
        });
    }

    function _quote(string memory json, string memory key) private view returns (R.QuoteEnvelopeV2 memory) {
        string memory p = string.concat(".records.", key, ".message");
        return R.QuoteEnvelopeV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            mandateHash: vm.parseJsonBytes32(json, string.concat(p, ".mandateHash")),
            providerSigner: vm.parseJsonAddress(json, string.concat(p, ".providerSigner")),
            payoutRecipient: vm.parseJsonAddress(json, string.concat(p, ".payoutRecipient")),
            fee: harness.parseUint256(json, string.concat(p, ".fee")),
            requiredFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".requiredFieldsCommit")),
            requiredFieldCount: harness.parseUint8(json, string.concat(p, ".requiredFieldCount")),
            quotedAt: harness.parseUint64(json, string.concat(p, ".quotedAt")),
            quoteExpiry: harness.parseUint64(json, string.concat(p, ".quoteExpiry"))
        });
    }

    function _acceptance(string memory json) private view returns (R.OrderAcceptanceV2 memory) {
        string memory p = ".records.acceptance.message";
        return R.OrderAcceptanceV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            mandateHash: vm.parseJsonBytes32(json, string.concat(p, ".mandateHash")),
            selectedQuoteHash: vm.parseJsonBytes32(json, string.concat(p, ".selectedQuoteHash")),
            consideredQuotesRoot: vm.parseJsonBytes32(json, string.concat(p, ".consideredQuotesRoot")),
            agreedFee: harness.parseUint256(json, string.concat(p, ".agreedFee")),
            payoutRecipient: vm.parseJsonAddress(json, string.concat(p, ".payoutRecipient")),
            acceptedAt: harness.parseUint64(json, string.concat(p, ".acceptedAt"))
        });
    }

    function _request(string memory json) private view returns (R.ReleaseRequestV2 memory) {
        string memory p = ".records.releaseRequest.message";
        return R.ReleaseRequestV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            parentHash: vm.parseJsonBytes32(json, string.concat(p, ".parentHash")),
            requestedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".requestedFieldsCommit")),
            itemCount: harness.parseUint32(json, string.concat(p, ".itemCount")),
            requestedAt: harness.parseUint64(json, string.concat(p, ".requestedAt"))
        });
    }

    function _ack(string memory json) private view returns (R.DeliveryAckV2 memory) {
        string memory p = ".records.deliveryAck.message";
        return R.DeliveryAckV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            deliveryId: vm.parseJsonBytes32(json, string.concat(p, ".deliveryId")),
            releaseRequestHash: vm.parseJsonBytes32(json, string.concat(p, ".releaseRequestHash")),
            releasedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".releasedFieldsCommit")),
            recordCommitment: vm.parseJsonBytes32(json, string.concat(p, ".recordCommitment")),
            ackedAt: harness.parseUint64(json, string.concat(p, ".ackedAt"))
        });
    }

    function _receipt(string memory json) private view returns (R.ReleaseReceiptV2 memory) {
        string memory p = ".records.releaseReceipt.message";
        return R.ReleaseReceiptV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            parentHash: vm.parseJsonBytes32(json, string.concat(p, ".parentHash")),
            releaseRequestHash: vm.parseJsonBytes32(json, string.concat(p, ".releaseRequestHash")),
            deliveryId: vm.parseJsonBytes32(json, string.concat(p, ".deliveryId")),
            deliveryAckHash: vm.parseJsonBytes32(json, string.concat(p, ".deliveryAckHash")),
            releasedFieldsCommit: vm.parseJsonBytes32(json, string.concat(p, ".releasedFieldsCommit")),
            approvalHash: vm.parseJsonBytes32(json, string.concat(p, ".approvalHash")),
            authorizedAt: harness.parseUint64(json, string.concat(p, ".authorizedAt")),
            releasedAt: harness.parseUint64(json, string.concat(p, ".releasedAt"))
        });
    }

    function _action(string memory json) private view returns (R.ActionRecordV2 memory) {
        string memory p = ".records.actionRecord.message";
        return R.ActionRecordV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            releaseReceiptHash: vm.parseJsonBytes32(json, string.concat(p, ".releaseReceiptHash")),
            outcomeCommit: vm.parseJsonBytes32(json, string.concat(p, ".outcomeCommit")),
            artifactHash: vm.parseJsonBytes32(json, string.concat(p, ".artifactHash")),
            checkCompleted: vm.parseJsonBool(json, string.concat(p, ".checkCompleted")),
            invoicedFee: harness.parseUint256(json, string.concat(p, ".invoicedFee")),
            payoutRecipient: vm.parseJsonAddress(json, string.concat(p, ".payoutRecipient")),
            completedAt: harness.parseUint64(json, string.concat(p, ".completedAt"))
        });
    }

    function _countersign(string memory json) private view returns (R.CountersignV2 memory) {
        string memory p = ".records.countersign.message";
        return R.CountersignV2({
            taskId: vm.parseJsonBytes32(json, string.concat(p, ".taskId")),
            actionRecordHash: vm.parseJsonBytes32(json, string.concat(p, ".actionRecordHash")),
            registerEntryHash: vm.parseJsonBytes32(json, string.concat(p, ".registerEntryHash")),
            signedAt: harness.parseUint64(json, string.concat(p, ".signedAt"))
        });
    }

    function _assertOrderEnvelopeKeys(string memory json) private view {
        harness.assertExactKeys(json, ".records", _orderRecordsKeys());
        harness.assertExactKeys(json, ".openings.mandate", _mandateOpeningKeys());
        harness.assertExactKeys(json, ".openings.alpha", _quoteOpeningKeys());
        harness.assertExactKeys(json, ".openings.beta", _quoteOpeningKeys());
        harness.assertExactKeys(json, ".openings.result", _resultOpeningKeys());
        harness.assertEnvelopeKeys(json, ".records.mandate", _mandateKeys());
        harness.assertEnvelopeKeys(json, ".records.alpha", _quoteKeys());
        harness.assertEnvelopeKeys(json, ".records.beta", _quoteKeys());
        harness.assertEnvelopeKeys(json, ".records.acceptance", _acceptanceKeys());
        harness.assertEnvelopeKeys(json, ".records.releaseRequest", _requestKeys());
        harness.assertEnvelopeKeys(json, ".records.deliveryAck", _ackKeys());
        harness.assertEnvelopeKeys(json, ".records.releaseReceipt", _receiptKeys());
        harness.assertEnvelopeKeys(json, ".records.actionRecord", _actionKeys());
    }

    function _assertCountersignedEnvelopeKeys(string memory json) private view {
        harness.assertExactKeys(json, ".records", _countersignedRecordsKeys());
        harness.assertExactKeys(json, ".openings.mandate", _mandateOpeningKeys());
        harness.assertExactKeys(json, ".openings.releaseRequest", _requestOpeningKeys());
        harness.assertExactKeys(json, ".openings.result", _resultOpeningKeys());
        harness.assertExactKeys(json, ".openings.registerEntry", _registerOpeningKeys());
        harness.assertEnvelopeKeys(json, ".records.mandate", _mandateKeys());
        harness.assertEnvelopeKeys(json, ".records.releaseRequest", _requestKeys());
        harness.assertEnvelopeKeys(json, ".records.deliveryAck", _ackKeys());
        harness.assertEnvelopeKeys(json, ".records.releaseReceipt", _receiptKeys());
        harness.assertEnvelopeKeys(json, ".records.actionRecord", _actionKeys());
        harness.assertEnvelopeKeys(json, ".records.countersign", _countersignKeys());
    }

    function _orderRecordsKeys() private pure returns (string[] memory keys) {
        keys = new string[](8);
        keys[0] = "mandate";
        keys[1] = "alpha";
        keys[2] = "beta";
        keys[3] = "acceptance";
        keys[4] = "releaseRequest";
        keys[5] = "deliveryAck";
        keys[6] = "releaseReceipt";
        keys[7] = "actionRecord";
    }

    function _countersignedRecordsKeys() private pure returns (string[] memory keys) {
        keys = new string[](6);
        keys[0] = "mandate";
        keys[1] = "releaseRequest";
        keys[2] = "deliveryAck";
        keys[3] = "releaseReceipt";
        keys[4] = "actionRecord";
        keys[5] = "countersign";
    }

    function _mandateOpeningKeys() private pure returns (string[] memory keys) {
        keys = new string[](2);
        keys[0] = "allowedNames";
        keys[1] = "mandatePolicySalt";
    }

    function _quoteOpeningKeys() private pure returns (string[] memory keys) {
        keys = new string[](2);
        keys[0] = "requiredNames";
        keys[1] = "quoteFieldsSalt";
    }

    function _requestOpeningKeys() private pure returns (string[] memory keys) {
        keys = new string[](2);
        keys[0] = "requestedNames";
        keys[1] = "quoteFieldsSalt";
    }

    function _resultOpeningKeys() private pure returns (string[] memory keys) {
        keys = new string[](2);
        keys[0] = "verdictCode";
        keys[1] = "resultOutcomeSalt";
    }

    function _registerOpeningKeys() private pure returns (string[] memory keys) {
        keys = new string[](4);
        keys[0] = "name";
        keys[1] = "role";
        keys[2] = "status";
        keys[3] = "asOfDate";
    }

    function _mandateKeys() private pure returns (string[] memory keys) {
        keys = new string[](12);
        keys[0] = "taskId";
        keys[1] = "family";
        keys[2] = "agent";
        keys[3] = "humanRoleHash";
        keys[4] = "maxFee";
        keys[5] = "allowedFieldsCommit";
        keys[6] = "maxItems";
        keys[7] = "maxItemsPerHour";
        keys[8] = "countersignRequired";
        keys[9] = "recordCommitment";
        keys[10] = "issuedAt";
        keys[11] = "expiry";
    }

    function _quoteKeys() private pure returns (string[] memory keys) {
        keys = new string[](9);
        keys[0] = "taskId";
        keys[1] = "mandateHash";
        keys[2] = "providerSigner";
        keys[3] = "payoutRecipient";
        keys[4] = "fee";
        keys[5] = "requiredFieldsCommit";
        keys[6] = "requiredFieldCount";
        keys[7] = "quotedAt";
        keys[8] = "quoteExpiry";
    }

    function _acceptanceKeys() private pure returns (string[] memory keys) {
        keys = new string[](7);
        keys[0] = "taskId";
        keys[1] = "mandateHash";
        keys[2] = "selectedQuoteHash";
        keys[3] = "consideredQuotesRoot";
        keys[4] = "agreedFee";
        keys[5] = "payoutRecipient";
        keys[6] = "acceptedAt";
    }

    function _requestKeys() private pure returns (string[] memory keys) {
        keys = new string[](5);
        keys[0] = "taskId";
        keys[1] = "parentHash";
        keys[2] = "requestedFieldsCommit";
        keys[3] = "itemCount";
        keys[4] = "requestedAt";
    }

    function _ackKeys() private pure returns (string[] memory keys) {
        keys = new string[](6);
        keys[0] = "taskId";
        keys[1] = "deliveryId";
        keys[2] = "releaseRequestHash";
        keys[3] = "releasedFieldsCommit";
        keys[4] = "recordCommitment";
        keys[5] = "ackedAt";
    }

    function _receiptKeys() private pure returns (string[] memory keys) {
        keys = new string[](9);
        keys[0] = "taskId";
        keys[1] = "parentHash";
        keys[2] = "releaseRequestHash";
        keys[3] = "deliveryId";
        keys[4] = "deliveryAckHash";
        keys[5] = "releasedFieldsCommit";
        keys[6] = "approvalHash";
        keys[7] = "authorizedAt";
        keys[8] = "releasedAt";
    }

    function _actionKeys() private pure returns (string[] memory keys) {
        keys = new string[](8);
        keys[0] = "taskId";
        keys[1] = "releaseReceiptHash";
        keys[2] = "outcomeCommit";
        keys[3] = "artifactHash";
        keys[4] = "checkCompleted";
        keys[5] = "invoicedFee";
        keys[6] = "payoutRecipient";
        keys[7] = "completedAt";
    }

    function _countersignKeys() private pure returns (string[] memory keys) {
        keys = new string[](4);
        keys[0] = "taskId";
        keys[1] = "actionRecordHash";
        keys[2] = "registerEntryHash";
        keys[3] = "signedAt";
    }

    function _domain(string memory json) private view returns (bytes32) {
        uint256 chain = harness.parseUint256(json, ".domain.chainId");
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
