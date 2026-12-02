// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../../src/xl/RouteGuard.sol";

interface Vm {
    function expectRevert(bytes calldata) external;
    function expectRevert(bytes4) external;
    function prank(address) external;
    function warp(uint256) external;
}

/// @dev Stand-in for a TapeOut processor: interprets a NAND netlist exactly like the on-chain VM
///      (signals 0/1 = constants, inputs from 2, each 7-byte NAND appends one signal, last nOut are outputs).
contract MockCircuits is ITapeOutCircuits {
    bytes public stored;
    uint256 public constant N_IN = 6;
    uint256 public constant N_OUT = 2;

    constructor(bytes memory nl) {
        stored = nl;
    }

    function setNetlist(bytes memory nl) external {
        stored = nl;
    }

    function netlist(uint256) external view returns (bytes memory) {
        return stored;
    }

    function eval(uint256, bytes calldata inputs) external view returns (bytes memory) {
        bytes memory nl = stored;
        uint256 gates = nl.length / 7;
        uint8[] memory sig = new uint8[](2 + N_IN + gates);
        sig[1] = 1;
        uint8 inByte = inputs.length > 0 ? uint8(inputs[0]) : 0;
        for (uint256 i = 0; i < N_IN; i++) sig[2 + i] = (inByte >> i) & 1;
        for (uint256 g = 0; g < gates; g++) {
            uint256 o = g * 7;
            uint256 a = (uint256(uint8(nl[o + 1])) << 16) | (uint256(uint8(nl[o + 2])) << 8) | uint8(nl[o + 3]);
            uint256 b = (uint256(uint8(nl[o + 4])) << 16) | (uint256(uint8(nl[o + 5])) << 8) | uint8(nl[o + 6]);
            sig[2 + N_IN + g] = (sig[a] & sig[b]) == 1 ? 0 : 1;
        }
        uint256 last = 2 + N_IN + gates;
        uint8 out;
        for (uint256 i = 0; i < N_OUT; i++) out |= sig[last - N_OUT + i] << uint8(i);
        return abi.encodePacked(out);
    }
}

contract RouteGuardTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    // Same bytes as apps/worker/src/xl/circuit.ts (16 NAND, 6 in, 2 out)
    bytes constant NETLIST =
        hex"0000000400000500000006000006000000070000090000000800000a00000002000002000000030000030000000c00000d0000000e00000e0000000b00000b0000000f000010000000040000040000001200000900000011000011000000140000130000001400001400000015000015";
    bytes32 constant NETLIST_HASH = 0x2dd9f975dc370f9d0042afba0587792c4cbc074de593b472c71d798aad9fbe7e;
    uint256 constant MAX_AGE = 2 hours;
    address constant REPORTER = address(0xBEEF);
    address constant POOL = address(0xF00D);

    MockCircuits cpu;
    RouteGuard guard;

    function setUp() public {
        vm.warp(1_000_000);
        cpu = new MockCircuits(NETLIST);
        guard = new RouteGuard(address(cpu), 1, NETLIST_HASH, MAX_AGE);
        guard.setReporter(REPORTER, true);
    }

    function _bit(uint8 x, uint8 i) internal pure returns (bool) {
        return (x >> i) & 1 == 1;
    }

    /// The rule written plainly (same as reference() in circuit.ts).
    function _expected(uint8 x) internal pure returns (RouteGuard.Verdict) {
        bool dnr = _bit(x, 0) || _bit(x, 1) || (_bit(x, 2) && _bit(x, 3)) || (_bit(x, 5) && !_bit(x, 4));
        if (dnr) return RouteGuard.Verdict.DO_NOT_ROUTE;
        if (_bit(x, 2) || _bit(x, 4)) return RouteGuard.Verdict.CAUTION;
        return RouteGuard.Verdict.ROUTE_OK;
    }

    function test_netlistHashMatchesPublishedValue() public pure {
        require(keccak256(NETLIST) == NETLIST_HASH, "hash");
    }

    function test_all64InputsMatchTheRule() public {
        for (uint8 x = 0; x < 64; x++) {
            vm.prank(REPORTER);
            guard.report(POOL, x);
            require(guard.verdictOf(POOL) == _expected(x), "verdict mismatch");
        }
    }

    function test_unknownPoolFailsClosed() public view {
        require(guard.verdictOf(address(0x1234)) == RouteGuard.Verdict.DO_NOT_ROUTE, "unknown");
        require(!guard.isRoutable(address(0x1234)), "routable");
    }

    function test_staleReportFailsClosed() public {
        vm.prank(REPORTER);
        guard.report(POOL, 0); // all clear
        require(guard.verdictOf(POOL) == RouteGuard.Verdict.ROUTE_OK, "fresh");
        vm.warp(block.timestamp + MAX_AGE + 1);
        require(guard.verdictOf(POOL) == RouteGuard.Verdict.DO_NOT_ROUTE, "stale");
    }

    function test_cautionIsRoutable() public {
        vm.prank(REPORTER);
        guard.report(POOL, 1 << 4); // CLOSED only
        require(guard.verdictOf(POOL) == RouteGuard.Verdict.CAUTION, "caution");
        require(guard.isRoutable(POOL), "routable");
    }

    function test_onlyReporter() public {
        vm.expectRevert(RouteGuard.NotReporter.selector);
        guard.report(POOL, 0);
    }

    function test_rejectsBadSignals() public {
        vm.prank(REPORTER);
        vm.expectRevert(RouteGuard.BadSignals.selector);
        guard.report(POOL, 64);
    }

    function test_reportMany() public {
        address[] memory pools = new address[](2);
        uint8[] memory sigs = new uint8[](2);
        pools[0] = address(0xA1);
        pools[1] = address(0xA2);
        sigs[0] = 0; // ROUTE_OK
        sigs[1] = 1 << 1; // THIN
        vm.prank(REPORTER);
        guard.reportMany(pools, sigs);
        require(guard.verdictOf(pools[0]) == RouteGuard.Verdict.ROUTE_OK, "a1");
        require(guard.verdictOf(pools[1]) == RouteGuard.Verdict.DO_NOT_ROUTE, "a2");
    }

    function test_reportManyLengthMismatch() public {
        address[] memory pools = new address[](2);
        uint8[] memory sigs = new uint8[](1);
        vm.prank(REPORTER);
        vm.expectRevert(RouteGuard.LengthMismatch.selector);
        guard.reportMany(pools, sigs);
    }

    function test_deployFailsOnWrongNetlist() public {
        MockCircuits other = new MockCircuits(hex"00000002000002");
        vm.expectRevert(RouteGuard.NetlistMismatch.selector);
        new RouteGuard(address(other), 1, NETLIST_HASH, MAX_AGE);
    }

    function test_netlistIntactDetectsUpgrade() public {
        require(guard.netlistIntact(), "intact");
        cpu.setNetlist(hex"00000002000002");
        require(!guard.netlistIntact(), "changed");
    }

    function test_onlyOwnerSetsReporter() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(RouteGuard.NotOwner.selector);
        guard.setReporter(address(0xBAD), true);
    }

    function test_twoStepOwnership() public {
        guard.transferOwnership(address(0xCAFE));
        require(guard.owner() == address(this), "not yet");
        vm.prank(address(0xCAFE));
        guard.acceptOwnership();
        require(guard.owner() == address(0xCAFE), "moved");
    }
}
