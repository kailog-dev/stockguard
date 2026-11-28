// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * Self-contained mirror of the Reactive Network system interface (reactive-lib-omni), same selectors as
 * ISystemContract. Named V2 so it can live next to DepegSentinelRSC.sol in one build.
 */
interface IReactiveSystemV2 {
    struct CallbackConfiguration_V_1_0 {
        uint256 chainId;
        address recipient;
        uint64 gasLimit;
        bytes payload;
    }

    function subscribe(uint256 chainId_, address contract_, uint256 topic0_, uint256 topic1_, uint256 topic2_, uint256 topic3_)
        external;

    function unsubscribe(uint256 chainId_, address contract_, uint256 topic0_, uint256 topic1_, uint256 topic2_, uint256 topic3_)
        external;

    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external;

    function debt(address contract_) external view returns (uint256);
}

/**
 * @title StockGuardSentinelV2: depeg sentinel + reporter watchdog (Reactive Omni Buildathon, "Every Second Counts")
 * @notice Two jobs, one reactive contract, no keeper bot:
 *
 *   1. Depeg sentinel (unchanged from v1): StockGuardRegistry.DepegAlertEmitted on Base Sepolia
 *      -> callback triggerCircuitBreaker(asset, depegBps).
 *
 *   2. Reporter watchdog (new): the registry is only as good as its reporter. If the off-chain reporter dies,
 *      the last grade stays "healthy" forever. v2 counts Reactive Cron ticks since the last
 *      StockGuardRegistry.MarketReported event. When `maxSilentTicks` ticks pass with no report, it trips the
 *      breaker on every watched asset (depegBps = 0 marks "reporter silent"). Fail closed, enforced by Reactive.
 *      Any new report re-arms the watchdog; the owner clears the breakers after checking the reporter.
 *
 * The registry accepts callbacks from exactly one reactive sender, so v2 replaces v1:
 *   registry.setReactiveSender(<v2>), then withdraw v1's balance so it stops reacting.
 *
 * Cron ticks come from the legacy system contract 0x...fffFfF on the Reactive chain itself. Every tick is billed,
 * so the default is Cron1000 (~17 min) and the owner can switch the watchdog off (unsubscribe) between demos.
 */
contract StockGuardSentinelV2 {
    struct LogRecord {
        uint256 chainId;
        address contractAddress;
        uint256 topic0;
        uint256 topic1;
        uint256 topic2;
        uint256 topic3;
        bytes data;
        uint256 blockNumber;
        uint256 opCode;
        uint256 blockHash;
        uint256 txHash;
        uint256 logIndex;
    }

    IReactiveSystemV2 internal constant SYSTEM = IReactiveSystemV2(0x8888888888888888888888888888888888888888);
    uint256 internal constant REACTIVE_IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;

    /// @notice Source of Cron events on the Reactive chain (dev.reactive.network, "Reactive Contracts").
    address public constant CRON_SOURCE = 0x0000000000000000000000000000000000fffFfF;
    uint256 public constant CRON100_TOPIC_0 = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;
    uint256 public constant CRON1000_TOPIC_0 = 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4;

    uint256 public constant DEPEG_ALERT_TOPIC_0 =
        uint256(keccak256("DepegAlertEmitted(address,uint256,uint256,uint256,uint256)"));
    /// @dev RiskGrade is an enum, so it is uint8 in the event signature.
    uint256 public constant MARKET_REPORTED_TOPIC_0 =
        uint256(keccak256("MarketReported(address,address,uint256,uint256,uint256,uint8)"));

    uint64 public constant MIN_CALLBACK_GAS = 100_000;
    uint64 public constant MAX_CALLBACK_GAS = 3_000_000;
    uint256 public constant MAX_WATCHED = 16;

    uint256 public immutable originChainId;
    uint256 public immutable destinationChainId;
    uint256 public immutable reactiveChainId;
    address public immutable registry;
    uint256 public immutable triggerBps;
    address public immutable owner;

    uint64 public callbackGasLimit = 1_000_000;

    // ---------------------------------------------------------------- watchdog state
    address[] internal _watched;
    uint256 public cronTopic;
    bool public watchdogEnabled;
    uint8 public maxSilentTicks;
    uint256 public silentTicks;
    bool public silenceFired;
    uint256 public lastReportOriginBlock;

    event SentinelFired(address indexed asset, uint256 depegBps, uint256 originTxHash, uint256 originLogIndex);
    event WatchdogFired(uint256 silentTicks, uint256 lastReportOriginBlock, uint256 assetsTripped);
    event ReporterBack(uint256 originBlock, uint256 silentTicksBefore);
    event WatchdogConfigured(bool enabled, uint256 cronTopic, uint8 maxSilentTicks);
    event WatchedSet(address[] assets);
    event CallbackGasLimitSet(uint64 gasLimit);

    error NotSystem();
    error NotOwner();
    error InsufficientBalance(uint256 required, uint256 available);
    error TransferFailed();
    error GasLimitOutOfRange(uint64 gasLimit);
    error TooManyAssets(uint256 count);
    error BadCronTopic(uint256 topic);
    error BadTicks(uint8 ticks);

    modifier onlySystem() {
        if (msg.sender != address(SYSTEM)) revert NotSystem();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /**
     * @param originChainId_      84532 (Base Sepolia)
     * @param destinationChainId_ 84532 (the registry is origin and destination)
     * @param registry_           StockGuardRegistry on Base Sepolia
     * @param triggerBps_         200 = 2.00 %
     * @param watched_            assets to fail closed when the reporter goes silent (max 16)
     * @param cronTopic_          CRON1000_TOPIC_0 (default) or CRON100_TOPIC_0 (faster, ~10x the cost)
     * @param maxSilentTicks_     ticks without any MarketReported before the watchdog fires (>= 2)
     */
    constructor(
        uint256 originChainId_,
        uint256 destinationChainId_,
        address registry_,
        uint256 triggerBps_,
        address[] memory watched_,
        uint256 cronTopic_,
        uint8 maxSilentTicks_
    ) payable {
        originChainId = originChainId_;
        destinationChainId = destinationChainId_;
        reactiveChainId = block.chainid;
        registry = registry_;
        triggerBps = triggerBps_;
        owner = msg.sender;

        _checkCron(cronTopic_);
        _checkTicks(maxSilentTicks_);
        _setWatched(watched_);
        cronTopic = cronTopic_;
        maxSilentTicks = maxSilentTicks_;

        SYSTEM.subscribe(originChainId_, registry_, DEPEG_ALERT_TOPIC_0, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(originChainId_, registry_, MARKET_REPORTED_TOPIC_0, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(block.chainid, CRON_SOURCE, cronTopic_, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        watchdogEnabled = true;
        emit WatchdogConfigured(true, cronTopic_, maxSilentTicks_);
    }

    // ================================================================ react

    function react(LogRecord calldata log_) external onlySystem {
        if (log_.chainId == reactiveChainId && log_.contractAddress == CRON_SOURCE) {
            if (log_.topic0 == cronTopic) _onTick();
            return;
        }
        if (log_.chainId != originChainId || log_.contractAddress != registry) return;

        if (log_.topic0 == DEPEG_ALERT_TOPIC_0) {
            address asset = address(uint160(log_.topic1));
            (,, uint256 depegBps,) = abi.decode(log_.data, (uint256, uint256, uint256, uint256));
            if (depegBps < triggerBps) return;
            _requestTrip(asset, depegBps);
            emit SentinelFired(asset, depegBps, log_.txHash, log_.logIndex);
        } else if (log_.topic0 == MARKET_REPORTED_TOPIC_0) {
            if (silenceFired) emit ReporterBack(log_.blockNumber, silentTicks);
            silentTicks = 0;
            silenceFired = false;
            lastReportOriginBlock = log_.blockNumber;
        }
    }

    function _onTick() internal {
        if (!watchdogEnabled || silenceFired) return;
        unchecked {
            silentTicks += 1;
        }
        if (silentTicks < maxSilentTicks) return;

        silenceFired = true;
        uint256 n = _watched.length;
        for (uint256 i; i < n; ++i) {
            _requestTrip(_watched[i], 0); // depegBps 0 = "reporter silent", grade goes CRITICAL in the registry
        }
        emit WatchdogFired(silentTicks, lastReportOriginBlock, n);
    }

    function _requestTrip(address asset, uint256 depegBps) internal {
        bytes memory payload = abi.encodeWithSignature(
            "triggerCircuitBreaker(address,address,uint256)",
            address(0), // replaced by Reactive with this contract's address
            asset,
            depegBps
        );
        SYSTEM.requestCallbackV_1_0(
            IReactiveSystemV2.CallbackConfiguration_V_1_0({
                chainId: destinationChainId,
                recipient: registry,
                gasLimit: callbackGasLimit,
                payload: payload
            })
        );
    }

    // ================================================================ owner

    /// @notice Turn the watchdog on or off. Off unsubscribes from Cron, so idle ticks stop costing lREACT.
    function setWatchdog(bool enabled, uint256 cronTopic_, uint8 maxSilentTicks_) external onlyOwner {
        _checkCron(cronTopic_);
        _checkTicks(maxSilentTicks_);
        if (watchdogEnabled) {
            SYSTEM.unsubscribe(reactiveChainId, CRON_SOURCE, cronTopic, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
        if (enabled) {
            SYSTEM.subscribe(reactiveChainId, CRON_SOURCE, cronTopic_, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
        watchdogEnabled = enabled;
        cronTopic = cronTopic_;
        maxSilentTicks = maxSilentTicks_;
        silentTicks = 0;
        silenceFired = false;
        emit WatchdogConfigured(enabled, cronTopic_, maxSilentTicks_);
    }

    function setWatched(address[] calldata assets) external onlyOwner {
        _setWatched(assets);
    }

    function setCallbackGasLimit(uint64 gasLimit_) external onlyOwner {
        if (gasLimit_ < MIN_CALLBACK_GAS || gasLimit_ > MAX_CALLBACK_GAS) revert GasLimitOutOfRange(gasLimit_);
        callbackGasLimit = gasLimit_;
        emit CallbackGasLimitSet(gasLimit_);
    }

    function watched() external view returns (address[] memory) {
        return _watched;
    }

    function _setWatched(address[] memory assets) internal {
        if (assets.length > MAX_WATCHED) revert TooManyAssets(assets.length);
        delete _watched;
        for (uint256 i; i < assets.length; ++i) {
            _watched.push(assets[i]);
        }
        emit WatchedSet(assets);
    }

    function _checkCron(uint256 topic) internal pure {
        if (topic != CRON100_TOPIC_0 && topic != CRON1000_TOPIC_0) revert BadCronTopic(topic);
    }

    function _checkTicks(uint8 ticks) internal pure {
        if (ticks < 2) revert BadTicks(ticks);
    }

    // ================================================================ payments (lREACT / REACT)

    function pay(uint256 amount_) external onlySystem {
        _send(payable(msg.sender), amount_);
    }

    function coverDebt() external {
        _send(payable(address(SYSTEM)), SYSTEM.debt(address(this)));
    }

    function withdraw(address payable to, uint256 amount) external onlyOwner {
        _send(to, amount);
    }

    receive() external payable {}

    function _send(address payable to, uint256 amount) internal {
        if (amount == 0) return;
        if (address(this).balance < amount) revert InsufficientBalance(amount, address(this).balance);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
