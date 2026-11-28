// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../src/StockGuardSentinelV2.sol";
import "../src/StockGuardRegistry.sol";

interface VmV2 {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function etch(address, bytes calldata) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
    function warp(uint256) external;
}

/// @dev Stand-in for the Reactive system contract (0x8888...8888) that records every call.
contract MockSystemV2 {
    struct Sub {
        uint256 chainId;
        address emitter;
        uint256 topic0;
    }

    Sub[] public subs;
    Sub[] public unsubs;
    bytes[] public payloads;
    uint64 public lastGas;
    address public lastRecipient;

    function subscribe(uint256 c, address a, uint256 t0, uint256, uint256, uint256) external {
        subs.push(Sub(c, a, t0));
    }

    function unsubscribe(uint256 c, address a, uint256 t0, uint256, uint256, uint256) external {
        unsubs.push(Sub(c, a, t0));
    }

    function requestCallbackV_1_0(IReactiveSystemV2.CallbackConfiguration_V_1_0 memory cfg) external {
        payloads.push(cfg.payload);
        lastGas = cfg.gasLimit;
        lastRecipient = cfg.recipient;
    }

    function debt(address) external pure returns (uint256) {
        return 0;
    }

    function subCount() external view returns (uint256) {
        return subs.length;
    }

    function unsubCount() external view returns (uint256) {
        return unsubs.length;
    }

    function callbackCount() external view returns (uint256) {
        return payloads.length;
    }

    function payloadAt(uint256 i) external view returns (bytes memory) {
        return payloads[i];
    }

    function callReact(StockGuardSentinelV2 rsc, StockGuardSentinelV2.LogRecord calldata log_) external {
        rsc.react(log_);
    }
}

contract StockGuardSentinelV2Test {
    VmV2 internal constant vm = VmV2(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address internal constant PROXY = address(0x476F44b11F5C942c58f4c8E3d0300E5710743585);
    uint256 internal constant BASE_SEPOLIA = 84532;
    address internal constant A1 = address(0xB201);
    address internal constant A2 = address(0xB202);

    StockGuardRegistry internal registry;
    StockGuardSentinelV2 internal rsc;
    MockSystemV2 internal sys;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.etch(SYSTEM, type(MockSystemV2).runtimeCode);
        sys = MockSystemV2(SYSTEM);
        registry = new StockGuardRegistry(PROXY);
        registry.registerAsset(A1, "AAPL", true, address(0));
        registry.registerAsset(A2, "MSTR", true, address(0));
        address[] memory w = new address[](2);
        w[0] = A1;
        w[1] = A2;
        // origin = destination = this chain, so recorded registry logs can be replayed as Reactive would
        rsc = new StockGuardSentinelV2(
            BASE_SEPOLIA, BASE_SEPOLIA, address(registry), 200, w, 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4, 3
        );
        registry.setReactiveSender(address(rsc));
    }

    // ------------------------------------------------------------ helpers

    function _tick() internal {
        StockGuardSentinelV2.LogRecord memory l;
        l.chainId = block.chainid;
        l.contractAddress = rsc.CRON_SOURCE();
        l.topic0 = rsc.cronTopic();
        sys.callReact(rsc, l);
    }

    function _reported(address asset, uint256 originBlock) internal {
        StockGuardSentinelV2.LogRecord memory l;
        l.chainId = BASE_SEPOLIA;
        l.contractAddress = address(registry);
        l.topic0 = rsc.MARKET_REPORTED_TOPIC_0();
        l.topic1 = uint256(uint160(asset));
        l.blockNumber = originBlock;
        sys.callReact(rsc, l);
    }

    function _depeg(address asset, uint256 bps) internal {
        StockGuardSentinelV2.LogRecord memory l;
        l.chainId = BASE_SEPOLIA;
        l.contractAddress = address(registry);
        l.topic0 = rsc.DEPEG_ALERT_TOPIC_0();
        l.topic1 = uint256(uint160(asset));
        l.data = abi.encode(uint256(100e8), uint256(103e8), bps, uint256(1_800_000_000));
        sys.callReact(rsc, l);
    }

    /// Delivers callback i to the registry the way the Reactive callback proxy does (RSC address injected).
    function _deliver(uint256 i) internal returns (bool ok) {
        bytes memory payload = sys.payloadAt(i);
        address sender = address(rsc);
        assembly {
            mstore(add(payload, 36), sender)
        }
        vm.prank(PROXY);
        (ok,) = address(registry).call(payload);
    }

    // ------------------------------------------------------------ wiring

    function testTopicsMatchRegistryEvents() public view {
        require(rsc.DEPEG_ALERT_TOPIC_0() == uint256(StockGuardRegistry.DepegAlertEmitted.selector), "depeg topic");
        require(rsc.MARKET_REPORTED_TOPIC_0() == uint256(StockGuardRegistry.MarketReported.selector), "report topic");
    }

    function testSubscribesDepegReportsAndCron() public view {
        require(sys.subCount() == 3, "three subscriptions");
        (uint256 c0, address e0, uint256 t0) = sys.subs(0);
        (uint256 c1, address e1, uint256 t1) = sys.subs(1);
        (uint256 c2, address e2, uint256 t2) = sys.subs(2);
        require(c0 == BASE_SEPOLIA && e0 == address(registry) && t0 == rsc.DEPEG_ALERT_TOPIC_0(), "depeg sub");
        require(c1 == BASE_SEPOLIA && e1 == address(registry) && t1 == rsc.MARKET_REPORTED_TOPIC_0(), "report sub");
        require(c2 == block.chainid && e2 == rsc.CRON_SOURCE() && t2 == rsc.CRON1000_TOPIC_0(), "cron sub");
        require(rsc.watchdogEnabled() && rsc.maxSilentTicks() == 3, "watchdog on");
    }

    function testUnsubscribeSelectorMatchesSubscribeShape() public pure {
        require(
            IReactiveSystemV2.unsubscribe.selector
                == bytes4(keccak256("unsubscribe(uint256,address,uint256,uint256,uint256,uint256)")),
            "unsubscribe selector"
        );
        require(IReactiveSystemV2.subscribe.selector == bytes4(0x5a6aced0), "subscribe selector (same as v1)");
        require(StockGuardSentinelV2.react.selector == bytes4(0x0d152c2c), "react selector (same as v1)");
    }

    // ------------------------------------------------------------ depeg path (v1 behaviour)

    function testDepegAboveThresholdTripsBreaker() public {
        _depeg(A1, 300);
        require(sys.callbackCount() == 1, "callback requested");
        require(_deliver(0), "callback accepted by registry");
        require(registry.getAsset(A1).circuitBreakerActive, "tripped");
        require(registry.getAsset(A1).breakerDepegBps == 300, "300 bps");
    }

    function testDepegBelowThresholdIgnored() public {
        _depeg(A1, 199);
        require(sys.callbackCount() == 0, "ignored");
    }

    // ------------------------------------------------------------ watchdog

    function testTicksBelowLimitDoNothing() public {
        _tick();
        _tick();
        require(rsc.silentTicks() == 2, "counting");
        require(sys.callbackCount() == 0, "no trip yet");
    }

    function testSilenceTripsEveryWatchedAssetOnce() public {
        _tick();
        _tick();
        _tick();
        require(rsc.silenceFired(), "fired");
        require(sys.callbackCount() == 2, "one callback per watched asset");
        require(_deliver(0) && _deliver(1), "registry accepts both");
        require(registry.getAsset(A1).circuitBreakerActive && registry.getAsset(A2).circuitBreakerActive, "both tripped");
        require(registry.getAsset(A1).breakerDepegBps == 0, "0 bps = reporter silent");
        require(!registry.isHealthy(A1), "consumers now fail closed");

        // more ticks while still silent: no repeated callbacks
        _tick();
        _tick();
        require(sys.callbackCount() == 2, "fires once per silence");
    }

    function testReportResetsAndRearms() public {
        _tick();
        _tick();
        _reported(A1, 1234);
        require(rsc.silentTicks() == 0 && rsc.lastReportOriginBlock() == 1234, "reset");
        _tick();
        _tick();
        require(sys.callbackCount() == 0, "counter restarted");

        _tick(); // 3rd tick since the report -> fire
        require(sys.callbackCount() == 2, "fired");
        _reported(A2, 1300); // reporter back
        require(!rsc.silenceFired() && rsc.silentTicks() == 0, "re-armed");
        _tick();
        _tick();
        _tick();
        require(sys.callbackCount() == 4, "fires again on the next silence");
    }

    function testRealRegistryReportResetsWatchdog() public {
        _tick();
        _tick();
        // reporter (this test contract deployed the registry) sends a real report; replay its log
        vm.recordLogs();
        registry.reportMarket(A1, 100e8, 100e8);
        VmV2.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(registry) && uint256(logs[i].topics[0]) == rsc.MARKET_REPORTED_TOPIC_0()) {
                StockGuardSentinelV2.LogRecord memory l;
                l.chainId = BASE_SEPOLIA;
                l.contractAddress = address(registry);
                l.topic0 = uint256(logs[i].topics[0]);
                l.topic1 = uint256(logs[i].topics[1]);
                l.data = logs[i].data;
                l.blockNumber = 77;
                sys.callReact(rsc, l);
                found = true;
            }
        }
        require(found, "MarketReported emitted with the topic v2 listens for");
        require(rsc.silentTicks() == 0, "real report resets");
    }

    function testIgnoresCronFromWrongSourceOrTopic() public {
        StockGuardSentinelV2.LogRecord memory l;
        l.chainId = block.chainid;
        l.contractAddress = address(0xBAD);
        l.topic0 = rsc.cronTopic();
        sys.callReact(rsc, l);
        l.contractAddress = rsc.CRON_SOURCE();
        l.topic0 = rsc.CRON100_TOPIC_0(); // not the subscribed interval
        sys.callReact(rsc, l);
        require(rsc.silentTicks() == 0, "ignored");
    }

    function testDisableUnsubscribesAndIgnoresTicks() public {
        uint256 cron1000 = rsc.CRON1000_TOPIC_0();
        rsc.setWatchdog(false, cron1000, 3);
        require(sys.unsubCount() == 1, "unsubscribed from cron");
        _tick();
        _tick();
        _tick();
        require(sys.callbackCount() == 0 && rsc.silentTicks() == 0, "off");

        uint256 cron100 = rsc.CRON100_TOPIC_0();
        rsc.setWatchdog(true, cron100, 2); // faster interval for a demo
        require(sys.subCount() == 4, "resubscribed");
        _tick();
        _tick();
        require(sys.callbackCount() == 2, "fires with the new settings");
    }

    function testOwnerOnlyAndBounds() public {
        address[] memory none = new address[](0);
        vm.prank(address(0xBEEF));
        vm.expectRevert(StockGuardSentinelV2.NotOwner.selector);
        rsc.setWatched(none);

        uint256 cron1000 = rsc.CRON1000_TOPIC_0();
        vm.expectRevert(abi.encodeWithSelector(StockGuardSentinelV2.BadTicks.selector, uint8(1)));
        rsc.setWatchdog(true, cron1000, 1);

        vm.expectRevert(abi.encodeWithSelector(StockGuardSentinelV2.BadCronTopic.selector, uint256(123)));
        rsc.setWatchdog(true, 123, 3);

        address[] memory many = new address[](17);
        vm.expectRevert(abi.encodeWithSelector(StockGuardSentinelV2.TooManyAssets.selector, uint256(17)));
        rsc.setWatched(many);
    }

    function testOnlySystemCanReactOrCollect() public {
        StockGuardSentinelV2.LogRecord memory l;
        vm.expectRevert(StockGuardSentinelV2.NotSystem.selector);
        rsc.react(l);
        vm.prank(address(0xBEEF));
        vm.expectRevert(StockGuardSentinelV2.NotSystem.selector);
        rsc.pay(1);
    }

    function testV1SenderRejectedAfterSwitch() public {
        // after setReactiveSender(v2) a callback carrying any other sender (e.g. v1) must revert
        bytes memory payload =
            abi.encodeWithSignature("triggerCircuitBreaker(address,address,uint256)", address(0xD1), A1, uint256(300));
        vm.prank(PROXY);
        (bool ok,) = address(registry).call(payload);
        require(!ok, "old sentinel cannot trip");
    }
}
