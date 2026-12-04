// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";

import {StockGuardRegistry} from "../../src/StockGuardRegistry.sol";
import {StockGuardHook} from "../../src/eth/StockGuardHook.sol";
import {HookMiner} from "../../src/eth/HookMiner.sol";
import {TestStockToken} from "../../src/eth/TestStockToken.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
    function envAddress(string calldata) external view returns (address);
}

/**
 * Deploys the SwapCheck demo on Base Sepolia, in one broadcast:
 *   1. StockGuardHook at a CREATE2-mined address carrying only the beforeSwap flag
 *   2. three TESTNET tokens: tUSDC, tMSTRc, tINTCc
 *   3. two v4 pools (tMSTRc/tUSDC, tINTCc/tUSDC), each with some liquidity
 *   4. each pool gated by the live registry verdict of the REAL asset it mirrors (MSTRc, INTCc)
 *
 * Uses Uniswap's official Base Sepolia deployments (developers.uniswap.org v4 deployments page).
 * The script checks they exist before broadcasting anything.
 *
 * Run (from contracts/):
 *   export ME=<deployer address>
 *   forge script script/eth/DeploySwapCheck.s.sol --rpc-url $BS --account stockguard-deployer --sender $ME --broadcast
 */
contract DeploySwapCheck {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    // ---- Uniswap v4, Base Sepolia (84532)
    IPoolManager internal constant PM = IPoolManager(0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408);
    PoolModifyLiquidityTest internal constant LP_ROUTER =
        PoolModifyLiquidityTest(0x37429cD17Cb1454C34E7F50b09725202Fd533039);
    address internal constant SWAP_ROUTER = 0x8B5bcC363ddE2614281aD875bad385E0A785D3B9;
    /// Deterministic CREATE2 deployer used by Foundry for `new X{salt: s}` in a broadcast.
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    // ---- StockGuard (pre-existing, Base Sepolia)
    StockGuardRegistry internal constant REGISTRY = StockGuardRegistry(payable(0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4));
    address internal constant MSTRC = 0xb2000000000000000000004884b426556b92883d;
    address internal constant INTCC = 0xB2000000000000000000004AFF16039bA04bdFBc;

    uint256 internal constant MAX_REPORT_AGE = 30 minutes; // keeper heartbeat is 15 min
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;
    uint256 internal constant SUPPLY = 1_000_000e18;

    struct Out {
        address hook;
        address tUSDC;
        address tMSTRc;
        address tINTCc;
        address mstrPool0;
        address mstrPool1;
        address intcPool0;
        address intcPool1;
    }

    function run() external returns (Out memory o) {
        address me = vm.envAddress("ME");

        // ---- preflight: fail before spending gas if anything is not where we expect it
        require(address(PM).code.length > 0, "PoolManager missing");
        require(address(LP_ROUTER).code.length > 0, "PoolModifyLiquidityTest missing");
        require(SWAP_ROUTER.code.length > 0, "PoolSwapTest missing");
        require(CREATE2_DEPLOYER.code.length > 0, "CREATE2 deployer missing");
        require(REGISTRY.getAsset(MSTRC).registered, "MSTRc not in registry");
        require(REGISTRY.getAsset(INTCC).registered, "INTCc not in registry");

        bytes memory initCode = abi.encodePacked(
            type(StockGuardHook).creationCode, abi.encode(PM, REGISTRY, me, MAX_REPORT_AGE)
        );
        (address expected, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, Hooks.BEFORE_SWAP_FLAG, initCode);

        vm.startBroadcast();

        StockGuardHook hook = new StockGuardHook{salt: salt}(PM, REGISTRY, me, MAX_REPORT_AGE);
        require(address(hook) == expected, "hook address mismatch");

        TestStockToken usdc = new TestStockToken("StockGuard Test USDC", "tUSDC", me, SUPPLY);
        TestStockToken mstr = new TestStockToken("StockGuard Test MSTRc", "tMSTRc", me, SUPPLY);
        TestStockToken intc = new TestStockToken("StockGuard Test INTCc", "tINTCc", me, SUPPLY);

        PoolKey memory kM = _pool(hook, address(mstr), address(usdc));
        PoolKey memory kI = _pool(hook, address(intc), address(usdc));

        hook.guardPool(kM, MSTRC);
        hook.guardPool(kI, INTCC);

        // allow the official test swap router to pull tokens for the demo swaps
        usdc.approve(SWAP_ROUTER, type(uint256).max);
        mstr.approve(SWAP_ROUTER, type(uint256).max);
        intc.approve(SWAP_ROUTER, type(uint256).max);

        vm.stopBroadcast();

        o = Out({
            hook: address(hook),
            tUSDC: address(usdc),
            tMSTRc: address(mstr),
            tINTCc: address(intc),
            mstrPool0: Currency.unwrap(kM.currency0),
            mstrPool1: Currency.unwrap(kM.currency1),
            intcPool0: Currency.unwrap(kI.currency0),
            intcPool1: Currency.unwrap(kI.currency1)
        });
    }

    /// Creates a 1:1 pool with the hook and seeds it with liquidity through the official test router.
    function _pool(StockGuardHook hook, address a, address b) internal returns (PoolKey memory key) {
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        key = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        PM.initialize(key, SQRT_PRICE_1_1);
        TestStockToken(c0).approve(address(LP_ROUTER), type(uint256).max);
        TestStockToken(c1).approve(address(LP_ROUTER), type(uint256).max);
        LP_ROUTER.modifyLiquidity(
            key, ModifyLiquidityParams({tickLower: -600, tickUpper: 600, liquidityDelta: 1_000e18, salt: 0}), ""
        );
    }
}
