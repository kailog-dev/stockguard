// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "solmate/src/tokens/ERC20.sol";

/// @notice TESTNET ONLY. A plain ERC-20 that stands in for a tokenized stock (or USDC) in the SwapCheck demo pools.
///         It has no value, no owner and no special logic. The pool it trades in is gated by the StockGuard verdict
///         of the REAL asset it mirrors (see StockGuardHook.guardPool); that mapping is stated in the README.
contract TestStockToken is ERC20 {
    constructor(string memory name_, string memory symbol_, address to, uint256 supply) ERC20(name_, symbol_, 18) {
        _mint(to, supply);
    }
}
