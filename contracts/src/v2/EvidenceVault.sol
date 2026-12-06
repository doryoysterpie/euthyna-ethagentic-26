// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract EvidenceVault is EIP712 {
    error ZeroAddress();

    address public immutable institutionAuthority;
    address public immutable releaseAuthority;
    address public immutable officer;
    IERC20 public immutable paymentToken;

    mapping(bytes32 taskId => bool) public anchoredTasks;
    mapping(bytes32 taskId => bytes32) public anchoredEvidence;

    constructor(address institution_, address release_, address officer_, address token_) EIP712("EvidenceVault", "1") {
        if (institution_ == address(0) || release_ == address(0) || officer_ == address(0) || token_ == address(0)) {
            revert ZeroAddress();
        }
        institutionAuthority = institution_;
        releaseAuthority = release_;
        officer = officer_;
        paymentToken = IERC20(token_);
    }
}
