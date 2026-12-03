// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Finds a CREATE2 salt so the deployed hook address carries exactly the wanted v4 permission bits.
/// @dev Uniswap v4 reads a hook's permissions from the low 14 bits of its address, so the address must be
///      mined. Used by the tests and by the deploy script (same code path, same result).
library HookMiner {
    uint160 internal constant FLAG_MASK = uint160((1 << 14) - 1);
    uint256 internal constant MAX_LOOP = 200_000;

    error SaltNotFound();

    /// @param deployer   the account that executes CREATE2 (a factory, or the CREATE2 deployer proxy)
    /// @param flags      the exact permission bits the address must have (e.g. Hooks.BEFORE_SWAP_FLAG)
    /// @param initCode   creationCode ++ abi.encode(constructor args)
    function find(address deployer, uint160 flags, bytes memory initCode)
        internal
        view
        returns (address hook, bytes32 salt)
    {
        bytes32 initCodeHash = keccak256(initCode);
        for (uint256 i; i < MAX_LOOP; ++i) {
            salt = bytes32(i);
            hook = computeAddress(deployer, salt, initCodeHash);
            if (uint160(hook) & FLAG_MASK == flags && hook.code.length == 0) return (hook, salt);
        }
        revert SaltNotFound();
    }

    function computeAddress(address deployer, bytes32 salt, bytes32 initCodeHash) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), deployer, salt, initCodeHash)))));
    }
}
