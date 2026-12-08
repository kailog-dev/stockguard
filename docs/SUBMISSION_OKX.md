# OKX X Layer TapeOut — submission

> Live X Layer Mainnet (`196`) pool data + X Layer Testnet (`1952`) circuit VM & `RouteGuard` deployment, with the netlist hash checked on-chain (`netlistIntact() == true`). Ready for 1-command mainnet tape-out via `docs/okx/TAPEOUT_RUNBOOK.md`.

## One-liner

StockGuard XL tells wallets, routers and AI agents which X Layer pools are safe to use for a tokenized stock, and which ones are not. The rule is a 16-gate NAND circuit taped out for X Layer.

## Problem

The same stock trades in many pools on X Layer, and they are not equal. Live readings from Nov 26–27, 2026 (US$1,000 buy, quoted on-chain through Uniswap QuoterV2):

| Stock | Healthy pool | Cost of a $1,000 buy | Thin pool | Cost of a $1,000 buy |
|---|---|---|---|---|
| TSLA | wTSLAx/USDC (Uniswap v3) | 0.07 % | wTSLAx/USDG (Uniswap v3) | 36,096 % |
| AAPL | wAAPLx/USDC (Uniswap v3) | 0.12 % | wAAPLx/USDG (Uniswap v3) | 2,129 % |
| CRCL | — | — | wCRCLx/USDG (Uniswap v3) | 94,087 % |

The thin pools move from minute to minute (the same wTSLAx/USDG pool read 31,789 % earlier on Nov 27); the figures above are single readings, and the live page shows the current ones.

A router or an agent that picks a pool by name alone can lose the whole order. Many pools also use look-alike quote tokens, have broken prices (one wQQQx pool reads $3.4 × 10⁵⁰), or have no independent price to check against.

## What it does

Every 60 seconds StockGuard XL:

1. **Finds real pools.** Uniswap v3 pools are kept only if the official X Layer factory (`0x4B2ab38D…6804`) confirms them through `getPool(token0, token1, fee)`. Uniswap v4 pools come from `Initialize` events on the official PoolManager. Token details are read from the token contracts, not from a listing.
2. **Measures depth with a real quote.** Uniswap QuoterV2 on X Layer returns what a $1,000 buy actually receives, including the fee and every tick crossed. Cost over 1 % → `THIN`.
3. **Checks the price against an independent reference.** In order: the same token contract on another chain (e.g. Ink), the Coinbase tokenized-stock NAV, or the original xStock on another chain. Off by ≥ 2 % → `GAP`; the same on the next check → `CONFIRMED`. No reference at all → `STALE`.
4. **Trusts dollars only by address.** USDG (Paxos) and USDC (Circle, X Layer bridge) are pinned by contract address. A stock-for-stock pool (e.g. wAAPLx/wSPYx) is priced through the other stock's own healthy stablecoin pool, using on-chain data only.
5. **Asks the circuit.** Six signals go in, one verdict comes out: `ROUTE_OK`, `CAUTION` or `DO_NOT_ROUTE`.

## The circuit (what is taped out)

    Inputs:  UNTRUSTED, THIN, GAP, CONFIRMED, CLOSED, STALE
    DO_NOT_ROUTE = UNTRUSTED ∨ THIN ∨ (GAP ∧ CONFIRMED) ∨ (STALE ∧ ¬CLOSED)
    CAUTION      = ¬DO_NOT_ROUTE ∧ (GAP ∨ CLOSED)
    ROUTE_OK     = neither

- 16 NAND gates, 112 bytes, TAP-02 format.
- Netlist hash: `0x2dd9f975dc370f9d0042afba0587792c4cbc074de593b472c71d798aad9fbe7e`
- All 64 input combinations are checked against the reference rule in tests (64/64).
- Fail closed: a consumer that cannot evaluate the circuit must treat the pool as `DO_NOT_ROUTE`.
- `CLOSED` uses the NYSE calendar, holidays and 1 p.m. early closes included. Tokenized stocks trade 24/7, but the reference price freezes when the US market is closed, so verdicts drop to `CAUTION` instead of `ROUTE_OK`.

## Why a circuit on X Layer

The rule is small, fixed and easy to audit, which suits a circuit well. Once taped out, anyone can run `eval` on X Layer with a pool's six signals and get the same verdict StockGuard publishes. The rule cannot be quietly changed afterwards, because the netlist hash is public. Routers, vaults and agents can depend on it without trusting StockGuard's server for the decision itself.

## Who it is for

| User | The decision they make | What StockGuard XL gives them |
|---|---|---|
| Wallets with a built-in swap (OKX Wallet and others on X Layer) | Which pool to quote for a user who taps "buy TSLA" | A warning or a block before a user is sent into a pool that would eat the order |
| DEX aggregators and routers on X Layer | Which pools to include in a route | A list of pools to skip, refreshed every minute, readable on-chain |
| AI trading agents | Whether to trade now, and where | A pre-trade check an agent can call by itself, paid per call |
| Tokenized-stock issuers and market makers (xStocks and wrappers) | Where their token trades badly | A market-quality view of every pool that lists their token |
| Lending and vault protocols that accept tokenized stocks | Whether a pool price is safe to read | The same verdict as a guard on deposits, like the GuardedVault example on Base |

## Why they pay, and why they keep using it

- **One bad route costs more than the service.** A $1,000 buy in the wrong TSLA pool on X Layer would have cost 36,096 % over mid (Nov 27); the right pool cost 0.07 %. A wallet that routes a user into the wrong pool loses the user.
- **The answer changes every minute.** Pools open, drain and break, and the US market opens and closes. A one-time list goes stale in hours, so the value is the live feed, not a report.
- **It is cheaper than building it.** Doing this in-house means finding real pools, pinning stablecoins, measuring depth with quotes, sourcing independent prices across chains and handling the NYSE calendar for every listed stock.

## Revenue model

| Tier | Who | Price (planned) | What they get |
|---|---|---|---|
| Public | Everyone | Free | The verdict page, the JSON feed with a delay, on-chain verdicts for listed pools |
| Per call (x402) | AI agents, small apps | $0.001 per check, paid in stablecoin | Live verdict for one pool, no account, no API key |
| Integration | Wallets, aggregators, routers | Monthly subscription | Live feed, webhooks when a verdict flips, history, uptime commitment |
| Issuer report | Tokenized-stock issuers, market makers | Monthly subscription | Pool-quality report for their tokens across chains |

The public tier stays free on purpose: it is how wallets and agents find the product and how the verdicts earn trust.

## How we reach users

1. **OKX ecosystem first.** X Layer is where xStocks trade on OKX's chain; the first integration targets are the X Layer DEX aggregators and the wallet teams, introduced through the X Layer builder program and Demo Day.
2. **Agent marketplaces.** List the x402 endpoint where agents discover paid tools, and ship a ready-made agent tool (MCP) that calls it.
3. **Open source as distribution.** The circuit, the verdict contract and the SDK are MIT-licensed; any router can read verdicts on-chain without talking to us.
4. **Public data people share.** Weekly "same stock, different pool" posts on X with the live numbers.

## TapeOut and X Layer integration

| Part | How StockGuard XL uses it | Status |
|---|---|---|
| TapeOut circuit | The routing rule itself: 16 NAND gates, 6 inputs, 2 outputs, TAP-02 (`0x2dd9…be7e`) | Live on X Layer Testnet `1952` (circuit ID `1`, `netlistIntact() == true`); mainnet runbook ready |
| `eval` on X Layer | Every verdict can be recomputed on-chain from the six published signals | Evaluated on-chain on X Layer Testnet with the real signals of 4 live mainnet pools (`ROUTE_OK`, `THIN`, `STALE`, `THIN+GAP+CONFIRMED`) + `CLOSED` (`CAUTION`) |
| RouteGuard contract (X Layer) | StockGuard posts each pool's six signals; the contract runs them through the circuit and stores the verdict. Routers read `verdictOf(pool)`. Our server supplies facts, the circuit makes the decision | Deployed on X Layer Testnet `1952` (`0xfBF0…44c4`); the constructor refuses to deploy unless the netlist hash matches |
| Uniswap v3 factory and QuoterV2 on X Layer | Pool authenticity (`getPool`) and real $1,000 quotes on X Layer Mainnet (`196`) | Live (`65` pools indexed every 60s) |

## Built during the event

StockGuard started on Base. Everything for X Layer is new and built for TapeOut Accelerate (Nov 26 onward): pool discovery on Uniswap v3 and v4, factory verification, QuoterV2 depth, cross-chain and stock-for-stock pricing, the 16-gate circuit and its tests, the verdict API, the live circuit page, the RouteGuard contract and the X Layer Testnet deployment.

## Demo video (under 3 minutes)

1. 0:00 Problem — same TSLA, two pools: 0.07 % vs 36,096 %.
2. 0:25 Who loses — wallets, routers and agents that pick a pool by name.
3. 0:40 The page — live verdicts, the "same stock, different pool" cards.
4. 1:10 The circuit — click a pool, watch the signals light the gates; netlist hash on screen.
5. 1:40 On X Layer — circuit VM & RouteGuard deployment, `eval` result, signals of 4 live mainnet pools evaluated on-chain.
6. 2:15 Users and money — free page, $0.001 per agent check, subscriptions for wallets and issuers.
7. 2:40 Close — read-only, open source, live now.

## Live

- Verdict page with the live circuit: [https://stockguard.dev/xl/](https://stockguard.dev/xl/) (click any pool to send its signals through the gates)
- JSON: [https://stockguard.dev/api/xl](https://stockguard.dev/api/xl)
- Snapshot at submission (X Layer Mainnet `196`, Dec 7, 2026): **65** pools judged (**41** Uniswap v3 + **24** Uniswap v4) — **15** `ROUTE_OK`, **0** `CAUTION` (taken during US market hours; outside them, the `ROUTE_OK` pools drop to `CAUTION`), **50** `DO_NOT_ROUTE`.

## On-chain (X Layer Testnet, chain 1952 — live mainnet pool signals)

Because the official TapeOut Factory (`0x1f09…0761`) is mainnet-only, the identical 112-byte TAP-02 NAND netlist (`0x2dd9…be7e`) is deployed via the `ITapeOutCircuits`-compatible VM (`MockCircuits`) alongside `RouteGuard` on X Layer Testnet (`1952`), evaluating real pools read from X Layer Mainnet (`196`). Mainnet tape-out is scripted and ready in `docs/okx/TAPEOUT_RUNBOOK.md`.

| Item | Value |
|---|---|
| Circuit VM (`ITapeOutCircuits`, ID `1`) | `0xdF847EF0e8454362EaB6F5F4c2b0E235580739DE` ([deploy tx](https://www.oklink.com/xlayer-test/tx/0x6b22664a3e3f0f9c16eb75ea896bb675812b24d4aa46b1e9ecdef9e9194cf5c3)) |
| `RouteGuard` contract | `0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4` ([deploy tx](https://www.oklink.com/xlayer-test/tx/0x6621baa1c9211161178baf081261bf82f0977cf96de28944aae7f7decbfa4421)) |
| Reporter setup (`setReporter`) | [`0xce36…bec3`](https://www.oklink.com/xlayer-test/tx/0xce36edd6b97214ff3143cbb10577e7c29aefda9c73136e634fc40fd68038bec3) |
| Netlist hash on-chain | `0x2dd9f975dc370f9d0042afba0587792c4cbc074de593b472c71d798aad9fbe7e` (`netlistIntact() == true`) |
| Report #1: `wAAPLx/wSPYx` (`0x0C7c…a584`) | `signals=0` → `verdictOf=2` (`ROUTE_OK`) · [`0x6591…4c4e`](https://www.oklink.com/xlayer-test/tx/0x659135083630443dfb12d3ac1224e7bd13907f3bc65d4f5c4baa84b197da4c4e) |
| Report #2: `wAAPLx/USDG` (`0xc44b…8fd2`) | `signals=2` (`THIN`, 1,339% impact) → `verdictOf=0` (`DO_NOT_ROUTE`) · [`0x31bd…9a7b`](https://www.oklink.com/xlayer-test/tx/0x31bd87cc37a34413be33cbb916b095310db291602b1d398cc9e21f2be7cf9a7b) |
| Report #3: `wGSx/wSPYx` (`0xD905…92f1`) | `signals=32` (`STALE`) → `verdictOf=0` (`DO_NOT_ROUTE`) · [`0x8b3f…85a8`](https://www.oklink.com/xlayer-test/tx/0x8b3fa22f69ae55449d548a5ce87cd181671976efedacaafa36e7fe04239785a8) |
| Report #4: `ANTx/USDG` (`0x437d…3136`) | `signals=14` (`THIN+GAP+CONFIRMED`) → `verdictOf=0` (`DO_NOT_ROUTE`) · [`0x8612…88da`](https://www.oklink.com/xlayer-test/tx/0x86125de9b46720a40b894c81bcd90d407e162c3bd3828122bcfde7a69bee88da) |
| Direct `eval(1, 0x10)` (`CLOSED`) | Returns `0x02` (`CAUTION`) |

## Read-only by design

StockGuard XL never routes, swaps or holds funds. It answers one question: "may this order go through this pool right now?" The answer is for other software to act on.

## Tests

- Circuit: 64/64 combinations plus real-pool cases (THIN, UNTRUSTED+GAP, CLOSED, GAP, GAP+CONFIRMED, STALE).
- RouteGuard Foundry suite: 13/13 tests passing (`test/xl/RouteGuard.t.sol`).
- Depth math in both token orders and the execution-cost formula.
- Market-hours check, holidays and early closes included.

## Links

- Repo: [https://github.com/kailog-dev/stockguard](https://github.com/kailog-dev/stockguard) (X Layer code in `apps/worker/src/xl/`, `apps/api/src/xl.ts`, `apps/web/public/xl/`, `contracts/src/xl/RouteGuard.sol`)
- Demo video: [https://youtu.be/XjI0To-qMRc](https://youtu.be/XjI0To-qMRc)
- X: @kailog_dev
