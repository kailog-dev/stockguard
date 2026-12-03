// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {TestERC20} from "@uniswap/v4-core/src/test/TestERC20.sol";

import {StockGuardRegistry} from "../../src/StockGuardRegistry.sol";
import {StockGuardHook} from "../../src/eth/StockGuardHook.sol";
import {HookMiner} from "../../src/eth/HookMiner.sol";

/// @dev Minimal Foundry cheatcode interface, so the suite runs without installing forge-std.
interface Vm {
    function prank(address) external;
    function warp(uint256) external;
    function expectRevert(bytes calldata) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
}

/// @dev Deploys the hook with CREATE2 so its address can be mined to carry the beforeSwap flag.
contract HookFactory {
    function deploy(bytes32 salt, IPoolManager pm, StockGuardRegistry reg, address owner_, uint256 maxAge)
        external
        returns (StockGuardHook)
    {
        return new StockGuardHook{salt: salt}(pm, reg, owner_, maxAge);
    }
}

/**
 * End-to-end tests against the real Uniswap v4 PoolManager (v4-core), real pools and real swaps.
 * The registry is the same StockGuardRegistry that runs on Base Sepolia.
 */
contract StockGuardHookTest {
    using PoolIdLibrary for PoolKey;

    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    // Registry key of the real asset this test pool mirrors (MSTRc on Base, as used by the live registry).
    address internal constant MSTRC = 0xb2000000000000000000004884b426556b92883d;
    uint256 internal constant NAV = 100e8;
    uint256 internal constant MAX_AGE = 30 minutes;
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;
    address internal constant STRANGER = address(0xBEEF);

    PoolManager internal manager;
    PoolSwapTest internal swapRouter;
    PoolModifyLiquidityTest internal lpRouter;
    StockGuardRegistry internal registry;
    HookFactory internal factory;
    StockGuardHook internal hook;
    PoolKey internal key;
    TestERC20 internal token0;
    TestERC20 internal token1;

    function setUp() public {
        vm.warp(1_800_000_000);

        manager = new PoolManager(address(this));
        swapRouter = new PoolSwapTest(manager);
        lpRouter = new PoolModifyLiquidityTest(manager);

        registry = new StockGuardRegistry(address(0));
        registry.registerAsset(MSTRC, "MSTRc", true, address(0));

        factory = new HookFactory();
        hook = _deployHook(MAX_AGE);

        TestERC20 a = new TestERC20(2 ** 128);
        TestERC20 b = new TestERC20(2 ** 128);
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);
        token0.approve(address(swapRouter), type(uint256).max);
        token1.approve(address(swapRouter), type(uint256).max);
        token0.approve(address(lpRouter), type(uint256).max);
        token1.approve(address(lpRouter), type(uint256).max);

        key = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        manager.initialize(key, SQRT_PRICE_1_1);
        lpRouter.modifyLiquidity(key, _lp(1e18), "");

        hook.guardPool(key, MSTRC);
        _report(NAV); // fresh, 0 bps -> grade A
    }

    // ------------------------------------------------------------------ helpers
    function _deployHook(uint256 maxAge) internal returns (StockGuardHook h) {
        bytes memory initCode = abi.encodePacked(
            type(StockGuardHook).creationCode, abi.encode(IPoolManager(address(manager)), registry, address(this), maxAge)
        );
        (address expected, bytes32 salt) = HookMiner.find(address(factory), Hooks.BEFORE_SWAP_FLAG, initCode);
        h = factory.deploy(salt, manager, registry, address(this), maxAge);
        require(address(h) == expected, "mined address mismatch");
    }

    function _lp(int256 liquidity) internal pure returns (ModifyLiquidityParams memory) {
        return ModifyLiquidityParams({tickLower: -120, tickUpper: 120, liquidityDelta: liquidity, salt: 0});
    }

    function _swap() internal {
        swapRouter.swap(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -1e15, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function _report(uint256 dexE8) internal {
        registry.reportMarket(MSTRC, NAV, dexE8);
    }

    /// @dev What the PoolManager reverts with when the hook refuses (ERC-7751 wrapped error).
    function _wrapped(bytes memory reason) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(hook),
            IHooks.beforeSwap.selector,
            reason,
            abi.encodePacked(Hooks.HookCallFailed.selector)
        );
    }

    function _reason() internal view returns (StockGuardHook.Reason) {
        return hook.preview(key).reason;
    }

    // ------------------------------------------------------------------ deployment
    function test_hookAddressCarriesOnlyBeforeSwapFlag() public view {
        require(uint160(address(hook)) & HookMiner.FLAG_MASK == Hooks.BEFORE_SWAP_FLAG, "flags");
        require(address(hook.poolManager()) == address(manager), "pm");
        require(address(hook.registry()) == address(registry), "registry");
        require(hook.maxReportAge() == MAX_AGE, "age");
    }

    function test_constructorRejectsAddressWithoutFlags() public {
        // salt 0 gives an address whose low bits are almost surely not exactly BEFORE_SWAP_FLAG
        bytes memory initCode = abi.encodePacked(
            type(StockGuardHook).creationCode,
            abi.encode(IPoolManager(address(manager)), registry, address(this), MAX_AGE)
        );
        address predicted = HookMiner.computeAddress(address(factory), bytes32(uint256(1 << 255)), keccak256(initCode));
        if (uint160(predicted) & HookMiner.FLAG_MASK == Hooks.BEFORE_SWAP_FLAG) return; // astronomically unlikely
        vm.expectRevert(abi.encodeWithSelector(Hooks.HookAddressNotValid.selector, predicted));
        factory.deploy(bytes32(uint256(1 << 255)), manager, registry, address(this), MAX_AGE);
    }

    function test_constructorRejectsBadMaxAge() public {
        bytes memory initCode = abi.encodePacked(
            type(StockGuardHook).creationCode, abi.encode(IPoolManager(address(manager)), registry, address(this), 1)
        );
        (, bytes32 salt) = HookMiner.find(address(factory), Hooks.BEFORE_SWAP_FLAG, initCode);
        vm.expectRevert(StockGuardHook.InvalidMaxReportAge.selector);
        factory.deploy(salt, manager, registry, address(this), 1);
    }

    // ------------------------------------------------------------------ swaps through the real PoolManager
    function test_swapPasses_whenHealthy() public {
        uint256 before0 = token0.balanceOf(address(this));
        uint256 before1 = token1.balanceOf(address(this));
        _swap();
        require(token0.balanceOf(address(this)) < before0, "token0 not spent");
        require(token1.balanceOf(address(this)) > before1, "token1 not received");
    }

    function test_swapPasses_gradeB_gapUnder2pct() public {
        _report(NAV - 1.99e8); // 199 bps -> grade B, still healthy
        _swap();
    }

    function test_swapRefused_whenGapAtOrAbove2pct() public {
        _report(NAV - 2e8); // 200 bps -> grade C
        vm.expectRevert(_wrapped(abi.encodeWithSelector(StockGuardHook.AssetUnhealthy.selector, MSTRC, uint8(3), 200)));
        _swap();
    }

    function test_swapRefused_whenPremiumAbove2pct() public {
        _report(NAV + 3e8); // trading 3% ABOVE NAV is just as unsafe to buy
        vm.expectRevert(_wrapped(abi.encodeWithSelector(StockGuardHook.AssetUnhealthy.selector, MSTRC, uint8(3), 300)));
        _swap();
    }

    function test_swapRefused_whenBreakerTripped() public {
        registry.ownerTriggerCircuitBreaker(MSTRC, 398); // Dec 3: -3.98%
        vm.expectRevert(_wrapped(abi.encodeWithSelector(StockGuardHook.BreakerActive.selector, MSTRC, 398)));
        _swap();
    }

    function test_swapRefused_whenReportStale() public {
        vm.warp(block.timestamp + MAX_AGE + 1);
        vm.expectRevert(
            _wrapped(abi.encodeWithSelector(StockGuardHook.StatusStale.selector, MSTRC, MAX_AGE + 1, MAX_AGE))
        );
        _swap();
    }

    function test_swapPasses_atExactMaxAge() public {
        vm.warp(block.timestamp + MAX_AGE);
        _swap();
    }

    function test_swapRefused_whenAssetNeverReported() public {
        address fresh = address(0xA11CE);
        registry.registerAsset(fresh, "NEWc", true, address(0));
        hook.guardPool(key, fresh);
        vm.expectRevert(
            _wrapped(abi.encodeWithSelector(StockGuardHook.StatusStale.selector, fresh, type(uint256).max, MAX_AGE))
        );
        _swap();
    }

    function test_swapRefused_whenNotOfficialIssuer() public {
        registry.registerAsset(MSTRC, "MSTRc", false, address(0)); // e.g. a look-alike token
        _report(NAV);
        vm.expectRevert(_wrapped(abi.encodeWithSelector(StockGuardHook.AssetUnhealthy.selector, MSTRC, uint8(4), 0)));
        _swap();
    }

    function test_swapRefused_whenPoolUnguarded() public {
        hook.unguardPool(key);
        vm.expectRevert(_wrapped(abi.encodeWithSelector(StockGuardHook.PoolNotGuarded.selector, key.toId())));
        _swap();
    }

    function test_recovery_breakerClearedAndFreshReport_swapsAgain() public {
        registry.ownerTriggerCircuitBreaker(MSTRC, 398);
        vm.expectRevert();
        _swap();

        vm.warp(block.timestamp + 7 minutes); // Dec 3 incident cleared after 7 minutes
        _report(NAV + 0.0006e8);              // back near NAV (+0.06%)
        registry.clearCircuitBreaker(MSTRC);
        require(_reason() == StockGuardHook.Reason.OK, "not OK after recovery");
        _swap();
    }

    function test_liquidityCanAlwaysExit_evenWhenBreakerActive() public {
        registry.ownerTriggerCircuitBreaker(MSTRC, 500);
        lpRouter.modifyLiquidity(key, _lp(-0.5e18), ""); // LPs are never trapped by the guard
    }

    // ------------------------------------------------------------------ preview (agents / UI pre-flight)
    function test_preview_matchesEveryState() public {
        require(_reason() == StockGuardHook.Reason.OK, "ok");
        require(hook.isSwapAllowed(key), "allowed");

        _report(NAV - 2.5e8);
        StockGuardHook.Verdict memory v = hook.preview(key);
        require(v.reason == StockGuardHook.Reason.UNHEALTHY && v.depegBps == 250 && v.grade == 3, "unhealthy");
        require(!hook.isSwapAllowed(key), "not allowed");

        registry.ownerTriggerCircuitBreaker(MSTRC, 412);
        v = hook.preview(key);
        require(v.reason == StockGuardHook.Reason.BREAKER_ACTIVE && v.depegBps == 412, "breaker");

        registry.clearCircuitBreaker(MSTRC);
        _report(NAV);
        vm.warp(block.timestamp + MAX_AGE + 60);
        v = hook.preview(key);
        require(v.reason == StockGuardHook.Reason.STALE && v.reportAge == MAX_AGE + 60, "stale");

        hook.unguardPool(key);
        require(_reason() == StockGuardHook.Reason.POOL_NOT_GUARDED, "unguarded");
    }

    /// @dev For any DEX price, a fresh report lets the swap through iff the gap is under 2.00%.
    function testFuzz_previewAgreesWithRegistryThreshold(uint256 dexE8) public {
        dexE8 = 1 + (dexE8 % (2 * NAV)); // 0 < dex < 2 * NAV
        _report(dexE8);
        uint256 bps = registry.computeDepegBps(NAV, dexE8);
        bool expectOk = bps < registry.GRADE_C_BPS();
        require(hook.isSwapAllowed(key) == expectOk, "threshold mismatch");
    }

    // ------------------------------------------------------------------ access control
    function test_onlyPoolManagerCanCallBeforeSwap() public {
        vm.expectRevert(StockGuardHook.NotPoolManager.selector);
        hook.beforeSwap(
            address(this), key, SwapParams({zeroForOne: true, amountSpecified: -1, sqrtPriceLimitX96: 0}), ""
        );
    }

    function test_guardPool_onlyOwner() public {
        vm.prank(STRANGER);
        vm.expectRevert(StockGuardHook.NotOwner.selector);
        hook.guardPool(key, MSTRC);
    }

    function test_guardPool_rejectsForeignHookAndUnknownAsset() public {
        PoolKey memory other = key;
        other.hooks = IHooks(address(0));
        vm.expectRevert(StockGuardHook.WrongHook.selector);
        hook.guardPool(other, MSTRC);

        vm.expectRevert(abi.encodeWithSelector(StockGuardHook.AssetNotRegistered.selector, address(0xDEAD)));
        hook.guardPool(key, address(0xDEAD));
    }

    function test_setMaxReportAge_boundsAndOwner() public {
        vm.expectRevert(StockGuardHook.InvalidMaxReportAge.selector);
        hook.setMaxReportAge(4 minutes);
        vm.expectRevert(StockGuardHook.InvalidMaxReportAge.selector);
        hook.setMaxReportAge(1 days + 1);

        vm.prank(STRANGER);
        vm.expectRevert(StockGuardHook.NotOwner.selector);
        hook.setMaxReportAge(1 hours);

        hook.setMaxReportAge(1 hours);
        require(hook.maxReportAge() == 1 hours, "age");
    }

    function test_twoStepOwnership() public {
        hook.transferOwnership(STRANGER);
        require(hook.owner() == address(this), "moved early");

        vm.expectRevert(StockGuardHook.NotPendingOwner.selector);
        hook.acceptOwnership();

        vm.prank(STRANGER);
        hook.acceptOwnership();
        require(hook.owner() == STRANGER && hook.pendingOwner() == address(0), "accept");

        vm.expectRevert(StockGuardHook.NotOwner.selector);
        hook.unguardPool(key);
    }

    function test_unusedCallbacksRevert() public {
        vm.expectRevert(StockGuardHook.HookNotImplemented.selector);
        hook.beforeInitialize(address(this), key, SQRT_PRICE_1_1);
    }
}
