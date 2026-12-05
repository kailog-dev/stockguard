# X Layer tape-out runbook (StockGuard routing circuit)

Mainnet, real funds, irreversible. Run each step, read its output, then go to the next.
Signing uses the Foundry keystore `xlayer-deployer` (0x39cb…3f3a), a mainnet-only wallet. It is NOT the Base Sepolia keeper key on the server; the key never appears in a command or a file.

## Cost (read on-chain Dec 2, 2026 with `scripts/xl/check-tapeout-fees.mjs`)

| Item | Amount |
| --- | --- |
| createCPU fee | 0.1 BEM |
| mint protocol fee | 0.01 BEM per mint call (one call) |
| NAND price | 0 (our own processor, mintPrice 0) |
| tapeout fee | 0.0013 OKB |
| gas (6–8 tx + RouteGuard deploy) | well under 0.001 OKB |
| **Total** | **0.11 BEM + about 0.003 OKB** (hold 0.15 BEM and 0.1 OKB) |

## 0. Setup and checks

```
cd ~/Desktop/stockguard-suite
export XL=https://rpc.xlayer.tech
export ME=0x39cbeeac0a60115ef212c845cb382a5664af3f3a
export FACTORY=0x1f09DAeFA827f02CBb40967cc91b259763760761
export BEM=0x60e62Efa9405d6873C5deaBD4E6CC91c25363952
export NETLIST=0x0000000400000500000006000006000000070000090000000800000a00000002000002000000030000030000000c00000d0000000e00000e0000000b00000b0000000f000010000000040000040000001200000900000011000011000000140000130000001400001400000015000015

node scripts/xl/tapeout-verify.mjs local                       # must print 64/64 and hash match
node scripts/xl/check-tapeout-fees.mjs                         # fees must still be 0.1 / 0.01 BEM, 0.0013 OKB
cast balance $ME --rpc-url $XL --ether                         # OKB, want ≥ 0.01
cast call $BEM "balanceOf(address)(uint256)" $ME --rpc-url $XL  # BEM (8 decimals), want ≥ 11000000
```

Stop if any check fails or a fee changed.

## 1. Create the StockGuard processor

```
cast send $BEM "approve(address,uint256)" $FACTORY 10000000 --account xlayer-deployer --rpc-url $XL
cast send $FACTORY "createCPU(string,string,string,uint256,uint256)" "StockGuard" "SGRD" "Routing rule for tokenized-stock pools on X Layer. Facts in, verdict out." 1000 0 --account xlayer-deployer --rpc-url $XL
```

Copy the transaction hash from the second command, then:

```
node scripts/xl/tapeout-verify.mjs cpu <createCPU tx hash>
export CPU=<processor (circuits) address printed>
export TR=<transistors address printed>
```

The argument order of `createCPU` comes from another team's working script; step 1's `cpu` check confirms the
result. If it prints nothing, stop and send the receipt for review before spending more.

## 2. Mint 16 NAND

```
cast send $BEM "approve(address,uint256)" $TR 1000000 --account xlayer-deployer --rpc-url $XL
cast send $TR "mint(uint256,uint256)" 0 16 --account xlayer-deployer --rpc-url $XL
cast call $TR "balanceOf(address,uint256)(uint256)" $ME 0 --rpc-url $XL   # must be 16
```

## 3. Tape out

```
cast send $CPU "tapeout(bytes,uint32,uint32)" $NETLIST 6 2 --value 0.0013ether --account xlayer-deployer --rpc-url $XL
node scripts/xl/tapeout-verify.mjs circuit $CPU           # prints the circuit id
export ID=<circuit id>
node scripts/xl/tapeout-verify.mjs verify $CPU $ID         # must print 64/64; copy the 4 demo evals
```

## 4. Deploy RouteGuard

```
cd contracts
forge test --match-path test/xl/RouteGuard.t.sol           # 13 tests must pass
forge create src/xl/RouteGuard.sol:RouteGuard --constructor-args $CPU $ID 0x2dd9f975dc370f9d0042afba0587792c4cbc074de593b472c71d798aad9fbe7e 7200 --account xlayer-deployer --rpc-url $XL --broadcast
export RG=<deployed address>
cast send $RG "setReporter(address,bool)" $ME true --account xlayer-deployer --rpc-url $XL
cd ..
```

The constructor reads the netlist back from the processor and refuses to deploy if its hash differs.
`maxAge` 7200 s: a pool with no report in the last two hours reads as DO_NOT_ROUTE (fail closed).

## 5. Report real pools (on-chain evals)

Pick four real pools from `https://stockguard.dev/api/xl` with different verdicts. Signals are bits:
UNTRUSTED 1, THIN 2, GAP 4, CONFIRMED 8, CLOSED 16, STALE 32 (add them up).

```
cast send $RG "report(address,uint8)" <pool> <signals> --account xlayer-deployer --rpc-url $XL
cast call $RG "verdictOf(address)(uint8)" <pool> --rpc-url $XL    # 0 DO_NOT_ROUTE, 1 CAUTION, 2 ROUTE_OK
cast call $RG "netlistIntact()(bool)" --rpc-url $XL              # true
```

Each `report` runs the circuit's `eval` inside the transaction, so the explorer shows the circuit deciding.

## 6. Fill the submission

Write into `docs/SUBMISSION_OKX.md`: processor address, tape-out tx, circuit id, netlist hash check, the four evals,
RouteGuard address and the four report tx hashes.
