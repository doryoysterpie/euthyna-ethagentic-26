// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Vm} from "forge-std/Vm.sol";
import {Test} from "forge-std/Test.sol";
import {SettlementFixture} from "./SettlementFixture.sol";
import {OrderRecords as R} from "../src/OrderRecords.sol";
import {SettlementVault} from "../src/SettlementVault.sol";

contract SettlementHandler is Test {
    SettlementVault private immutable vault;
    bytes[] private orders;
    mapping(bytes32 => uint256) public successes;
    uint256 public fees;
    bool public incorrectTransfer;
    uint256 private immutable earliest;
    uint256 private immutable latest;

    constructor(SettlementVault target, bytes[] memory envelopes, uint256 start, uint256 end) {
        vault = target;
        earliest = start;
        latest = end;
        for (uint256 i; i < envelopes.length; ++i) {
            orders.push(envelopes[i]);
        }
    }

    function warp(uint256 seed) external {
        vm.warp(bound(seed, earliest - 1, latest + 1));
    }

    function attempt(uint8 index, bool alter) external {
        R.SettlementEnvelope memory e = abi.decode(orders[index % orders.length], (R.SettlementEnvelope));
        bytes32 id = e.mandate.message.orderId;
        if (alter) e.result.signature[0] ^= 0x01;
        bool eligible = !alter && successes[id] == 0 && block.timestamp >= earliest && block.timestamp <= latest;
        vm.recordLogs();
        try vault.settleOrder(e) {
            assertTrue(eligible, "ineligible settlement succeeded");
            successes[id]++;
            fees += e.acceptance.message.agreedFee;
            uint256 transfers;
            Vm.Log[] memory entries = vm.getRecordedLogs();
            for (uint256 i; i < entries.length; ++i) {
                Vm.Log memory entry = entries[i];
                if (
                    entry.emitter != address(vault.paymentToken()) || entry.topics.length != 3
                        || entry.topics[0] != keccak256("Transfer(address,address,uint256)")
                ) continue;
                transfers++;
                if (
                    address(uint160(uint256(entry.topics[1]))) != address(vault)
                        || address(uint160(uint256(entry.topics[2]))) != e.acceptance.message.payoutRecipient
                        || abi.decode(entry.data, (uint256)) != e.acceptance.message.agreedFee
                ) incorrectTransfer = true;
            }
            if (transfers != 1) incorrectTransfer = true;
        } catch {
            assertFalse(eligible, "eligible settlement reverted");
        }
    }
}

contract SettlementInvariantTest is SettlementFixture {
    SettlementHandler private handler;
    bytes32[4] private ids;
    uint256 private funded;

    function setUp() public override {
        super.setUp();
        funded = token.balanceOf(address(vault));
        bytes[] memory envelopes = new bytes[](ids.length);
        R.SettlementEnvelope memory e = _env();
        for (uint256 i; i < ids.length; ++i) {
            ids[i] = keccak256(abi.encode(i));
            address recipient = address(uint160(0x1000 + i));
            e.mandate.message.orderId = ids[i];
            e.winningQuote.message.orderId = ids[i];
            e.acceptance.message.orderId = ids[i];
            e.releaseReceipt.message.orderId = ids[i];
            e.result.message.orderId = ids[i];
            e.winningQuote.message.payoutRecipient = recipient;
            e.acceptance.message.payoutRecipient = recipient;
            e.result.message.payoutRecipient = recipient;
            e.winningQuote.message.fee = i + 1;
            e.acceptance.message.agreedFee = i + 1;
            e.result.message.invoicedFee = i + 1;
            _signOrder(e, BrokenLink.None);
            envelopes[i] = abi.encode(e);
        }
        handler = new SettlementHandler(vault, envelopes, e.result.message.completedAt, e.mandate.message.expiry);
        handler.attempt(0, false);
        bytes4[] memory selectors = new bytes4[](2);
        selectors[0] = handler.attempt.selector;
        selectors[1] = handler.warp.selector;
        targetSelector(FuzzSelector(address(handler), selectors));
        targetContract(address(handler));
    }

    function invariant_atMostOnePayment() public view {
        for (uint256 i; i < ids.length; ++i) {
            assertLe(handler.successes(ids[i]), 1, "repeat payment");
        }
    }

    function invariant_conservesFunding() public view {
        assertEq(token.balanceOf(address(vault)) + handler.fees(), funded, "funding mismatch");
    }

    function invariant_anchorMatchesSettlement() public view {
        for (uint256 i; i < ids.length; ++i) {
            assertEq(vault.anchoredEvidence(ids[i]) != 0, vault.settledOrders(ids[i]), "anchor mismatch");
            assertEq(vault.settledOrders(ids[i]), handler.successes(ids[i]) != 0, "settlement mismatch");
        }
    }

    function invariant_transfersMatchEnvelopes() public view {
        assertFalse(handler.incorrectTransfer(), "unexpected transfer");
    }
}
