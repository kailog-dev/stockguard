// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {StockGuardRegistry} from "../StockGuardRegistry.sol";

/**
 * @title StockGuardHook
 * @notice Uniswap v4 hook that asks StockGuard before every swap in a tokenized-stock pool.
 *         If the stock's price is not safe to trade on right now, the swap does not happen.
 *
 *  A swap is allowed only when ALL of these hold for the pool's guarded asset:
 *    1. the pool was registered with this hook by the owner (unknown pool  -> refuse)
 *    2. the asset is registered in StockGuardRegistry          (unknown asset -> refuse)
 *    3. the last trusted market report is fresh enough         (silent oracle -> refuse)
 *    4. the circuit breaker is off                             (live depeg    -> refuse)
 *    5. registry.isHealthy(asset): official issuer, grade A/B  (gap >= 2%     -> refuse)
 *
 *  Fail closed: "no data" is treated as unsafe. A dead keeper blocks swaps instead of silently
 *  allowing them. If the registry call itself reverts, the swap reverts too.
 *
 *  The pool -> asset mapping is explicit (set by the owner) rather than guessed from the pool's
 *  currencies. On testnet the pool trades test tokens, and the mapping points it at the registry
 *  entry of the real tokenized stock whose live verdict it mirrors. This is stated in the README.
 *
 *  Only the beforeSwap permission is used. The hook never touches balances or fees
 *  (BeforeSwapDelta is always zero), holds no funds, and cannot move user tokens.
 *
 *  preview() runs the exact same checks without reverting, so agents and UIs can ask
 *  "would this swap pass, and if not, why?" before signing anything.
 */
contract StockGuardHook is IHooks {
    using PoolIdLibrary for PoolKey;

    // ------------------------------------------------------------------ types
    /// @notice Why a swap would be refused. OK means it passes.
    enum Reason {
        OK,               // 0
        POOL_NOT_GUARDED, // 1 - pool not registered with this hook
        NOT_REGISTERED,   // 2 - asset unknown to the registry
        STALE,            // 3 - no trusted report within maxReportAge
        BREAKER_ACTIVE,   // 4 - circuit breaker tripped
        UNHEALTHY         // 5 - not official, or grade C / CRITICAL (gap >= 2%)
    }

    struct Verdict {
        Reason reason;
        address asset;
        uint8 grade;          // StockGuardRegistry.RiskGrade
        uint256 depegBps;     // last trusted gap vs NAV
        uint256 reportAge;    // seconds since the last trusted report (type(uint256).max if never)
    }

    // ------------------------------------------------------------------ constants
    uint256 public constant MIN_REPORT_AGE = 5 minutes;
    uint256 public constant MAX_REPORT_AGE = 1 days;

    // ------------------------------------------------------------------ storage
    IPoolManager public immutable poolManager;
    StockGuardRegistry public immutable registry;

    address public owner;
    address public pendingOwner;
    /// @notice A report older than this counts as "no data". The keeper heartbeat is 15 minutes.
    uint256 public maxReportAge;
    /// @notice Pool -> registry asset whose verdict gates that pool.
    mapping(PoolId => address) public guardedAsset;

    // ------------------------------------------------------------------ events
    event PoolGuarded(PoolId indexed poolId, address indexed asset);
    event PoolUnguarded(PoolId indexed poolId);
    event MaxReportAgeSet(uint256 maxReportAge);
    event SwapChecked(PoolId indexed poolId, address indexed asset, uint8 grade, uint256 depegBps, uint256 reportAge);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ------------------------------------------------------------------ errors (readable refusal reasons)
    error PoolNotGuarded(PoolId poolId);
    error AssetNotRegistered(address asset);
    error StatusStale(address asset, uint256 reportAge, uint256 maxReportAge);
    error BreakerActive(address asset, uint256 breakerDepegBps);
    error AssetUnhealthy(address asset, uint8 grade, uint256 depegBps);

    error NotPoolManager();
    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error WrongHook();
    error InvalidMaxReportAge();
    error HookNotImplemented();

    // ------------------------------------------------------------------ modifiers
    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IPoolManager poolManager_, StockGuardRegistry registry_, address owner_, uint256 maxReportAge_) {
        if (address(poolManager_) == address(0) || address(registry_) == address(0) || owner_ == address(0)) {
            revert ZeroAddress();
        }
        if (maxReportAge_ < MIN_REPORT_AGE || maxReportAge_ > MAX_REPORT_AGE) revert InvalidMaxReportAge();
        // The deploy address must carry exactly the beforeSwap flag (mined with CREATE2).
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());

        poolManager = poolManager_;
        registry = registry_;
        owner = owner_;
        maxReportAge = maxReportAge_;
        emit OwnershipTransferred(address(0), owner_);
        emit MaxReportAgeSet(maxReportAge_);
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeSwap = true;
    }

    // ================================================================== admin
    /// @notice Gate a pool on an asset's StockGuard verdict. The asset must already be in the registry.
    function guardPool(PoolKey calldata key, address asset) external onlyOwner {
        if (address(key.hooks) != address(this)) revert WrongHook();
        if (asset == address(0)) revert ZeroAddress();
        if (!registry.getAsset(asset).registered) revert AssetNotRegistered(asset);
        PoolId id = key.toId();
        guardedAsset[id] = asset;
        emit PoolGuarded(id, asset);
    }

    /// @notice Remove a pool's mapping. Swaps in it are then refused (fail closed), never allowed.
    function unguardPool(PoolKey calldata key) external onlyOwner {
        PoolId id = key.toId();
        delete guardedAsset[id];
        emit PoolUnguarded(id);
    }

    function setMaxReportAge(uint256 maxReportAge_) external onlyOwner {
        if (maxReportAge_ < MIN_REPORT_AGE || maxReportAge_ > MAX_REPORT_AGE) revert InvalidMaxReportAge();
        maxReportAge = maxReportAge_;
        emit MaxReportAgeSet(maxReportAge_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ================================================================== the check
    /// @notice Same checks as beforeSwap, without reverting. For agents and UIs (pre-flight).
    function preview(PoolKey calldata key) external view returns (Verdict memory) {
        return _verdict(key.toId());
    }

    /// @notice Convenience: true when a swap in this pool would pass right now.
    function isSwapAllowed(PoolKey calldata key) external view returns (bool) {
        return _verdict(key.toId()).reason == Reason.OK;
    }

    function _verdict(PoolId id) internal view returns (Verdict memory v) {
        v.reportAge = type(uint256).max;
        v.asset = guardedAsset[id];
        if (v.asset == address(0)) {
            v.reason = Reason.POOL_NOT_GUARDED;
            return v;
        }

        StockGuardRegistry.AssetStatus memory s = registry.getAsset(v.asset);
        v.grade = uint8(s.latestGrade);
        v.depegBps = s.circuitBreakerActive ? s.breakerDepegBps : s.lastDepegBps;
        if (!s.registered) {
            v.reason = Reason.NOT_REGISTERED;
            return v;
        }

        // lastReportAt is never in the future (set from block.timestamp), so no underflow.
        if (s.lastReportAt != 0) v.reportAge = block.timestamp - uint256(s.lastReportAt);

        // Order matters: a tripped breaker is the most specific reason, then silence, then grade.
        if (s.circuitBreakerActive) {
            v.reason = Reason.BREAKER_ACTIVE;
        } else if (v.reportAge > maxReportAge) {
            v.reason = Reason.STALE;
        } else if (!registry.isHealthy(v.asset)) {
            v.reason = Reason.UNHEALTHY;
        } else {
            v.reason = Reason.OK;
        }
    }

    // ================================================================== IHooks
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        Verdict memory v = _verdict(id);

        if (v.reason == Reason.POOL_NOT_GUARDED) revert PoolNotGuarded(id);
        if (v.reason == Reason.NOT_REGISTERED) revert AssetNotRegistered(v.asset);
        if (v.reason == Reason.BREAKER_ACTIVE) revert BreakerActive(v.asset, v.depegBps);
        if (v.reason == Reason.STALE) revert StatusStale(v.asset, v.reportAge, maxReportAge);
        if (v.reason == Reason.UNHEALTHY) revert AssetUnhealthy(v.asset, v.grade, v.depegBps);

        emit SwapChecked(id, v.asset, v.grade, v.depegBps, v.reportAge);
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    // Every other callback is disabled by the address flags; the pool manager never calls them.
    // They revert anyway, so a misconfigured deploy fails loudly instead of doing something silent.

    function beforeInitialize(address, PoolKey calldata, uint160) external pure override returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure override returns (bytes4) {
        revert HookNotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure override returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure override returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        override
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert HookNotImplemented();
    }
}
