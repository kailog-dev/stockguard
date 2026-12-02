// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The two TapeOut processor functions RouteGuard uses.
interface ITapeOutCircuits {
    /// @dev Inputs and outputs are bit-packed, little-endian: input i is byte i/8, bit i%8.
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
    function netlist(uint256 id) external view returns (bytes memory);
}

/// @title RouteGuard — StockGuard's routing verdicts for X Layer pools, decided by a TapeOut circuit
/// @notice StockGuard posts six facts per pool. The taped-out circuit turns them into a verdict.
///         Routers, wallets and agents read `verdictOf(pool)`. The server supplies facts; the circuit decides.
/// @dev Signal bits (bit i = input pin i): 0 UNTRUSTED, 1 THIN, 2 GAP, 3 CONFIRMED, 4 CLOSED, 5 STALE.
///      Circuit outputs: bit 0 DO_NOT_ROUTE, bit 1 CAUTION, neither = ROUTE_OK.
///      Fail closed: a pool with no report, or a report older than `maxAge`, reads as DO_NOT_ROUTE.
contract RouteGuard {
    enum Verdict {
        DO_NOT_ROUTE, // 0 = default value, so anything unset fails closed
        CAUTION,
        ROUTE_OK
    }

    struct Entry {
        uint8 signals;
        uint8 outputs;
        uint64 updatedAt;
    }

    ITapeOutCircuits public immutable processor;
    uint256 public immutable circuitId;
    bytes32 public immutable netlistHash;
    uint256 public immutable maxAge;

    address public owner;
    address public pendingOwner;
    mapping(address => bool) public isReporter;
    mapping(address => Entry) public entries;

    event Reported(address indexed pool, uint8 signals, uint8 outputs, Verdict verdict);
    event ReporterSet(address indexed reporter, bool allowed);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotReporter();
    error NetlistMismatch();
    error BadSignals();
    error EmptyEval();
    error LengthMismatch();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyReporter() {
        if (!isReporter[msg.sender]) revert NotReporter();
        _;
    }

    /// @param processor_ TapeOut processor (circuits contract) that holds the circuit
    /// @param circuitId_ id returned by tapeout()
    /// @param expectedNetlistHash keccak256 of the published netlist; deployment fails if the chain disagrees
    /// @param maxAge_ seconds a report stays valid before the pool fails closed
    constructor(address processor_, uint256 circuitId_, bytes32 expectedNetlistHash, uint256 maxAge_) {
        if (keccak256(ITapeOutCircuits(processor_).netlist(circuitId_)) != expectedNetlistHash) revert NetlistMismatch();
        processor = ITapeOutCircuits(processor_);
        circuitId = circuitId_;
        netlistHash = expectedNetlistHash;
        maxAge = maxAge_;
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    // ---------------------------------------------------------------- reporting

    function report(address pool, uint8 signals) external onlyReporter {
        _report(pool, signals);
    }

    function reportMany(address[] calldata pools, uint8[] calldata signals) external onlyReporter {
        if (pools.length != signals.length) revert LengthMismatch();
        for (uint256 i = 0; i < pools.length; i++) {
            _report(pools[i], signals[i]);
        }
    }

    function _report(address pool, uint8 signals) internal {
        if (signals >= 64) revert BadSignals();
        bytes memory out = processor.eval(circuitId, abi.encodePacked(signals));
        if (out.length == 0) revert EmptyEval();
        uint8 outputs = uint8(out[0]) & 3;
        entries[pool] = Entry(signals, outputs, uint64(block.timestamp));
        emit Reported(pool, signals, outputs, _decode(outputs));
    }

    // ---------------------------------------------------------------- reading

    /// @notice The verdict a router should act on. Unknown or stale pools return DO_NOT_ROUTE.
    function verdictOf(address pool) public view returns (Verdict) {
        Entry memory e = entries[pool];
        if (e.updatedAt == 0 || block.timestamp - e.updatedAt > maxAge) return Verdict.DO_NOT_ROUTE;
        return _decode(e.outputs);
    }

    /// @notice True for ROUTE_OK and CAUTION. A router that wants to be strict can require ROUTE_OK instead.
    function isRoutable(address pool) external view returns (bool) {
        return verdictOf(pool) != Verdict.DO_NOT_ROUTE;
    }

    /// @notice False if the processor's stored netlist no longer matches the one this guard was built on
    ///         (TapeOut contracts are upgradeable). Monitors should alert on false.
    function netlistIntact() external view returns (bool) {
        return keccak256(processor.netlist(circuitId)) == netlistHash;
    }

    function _decode(uint8 outputs) internal pure returns (Verdict) {
        if (outputs & 1 != 0) return Verdict.DO_NOT_ROUTE;
        if (outputs & 2 != 0) return Verdict.CAUTION;
        return Verdict.ROUTE_OK;
    }

    // ---------------------------------------------------------------- admin

    function setReporter(address reporter, bool allowed) external onlyOwner {
        isReporter[reporter] = allowed;
        emit ReporterSet(reporter, allowed);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }
}
