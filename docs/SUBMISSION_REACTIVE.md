# Reactive Omni Buildathon — submission draft

Track: **Every Second Counts** (DeFi where reaction time matters; Base Sepolia + Lasna)

## One-liner

StockGuard trips an on-chain circuit breaker for tokenized stocks on Base the moment their DEX price breaks away from NAV —
the Reactive contract is the only thing between the alert and the breaker. No keeper bot.

**Measured:** origin report → breaker in **2 s median, 2 s max** over a 5-round drill series (8 blocks median on Base Sepolia);
every transaction is linked below.

**And if our server dies:** the v2 sentinel also listens to Reactive Cron. When no report arrives for 3 Cron1000 ticks it
trips the breaker by itself (fail closed). Watchdog drill: worker stopped → breaker tripped on both watched assets and a
vault deposit was refused, with no server involved.

## Problem

Coinbase tokenized stocks on Base trade around the clock, but their Chainlink NAV only moves during US market hours.
Nights, weekends and thin pools let the DEX price drift. Protocols that accept these tokens (lending, vaults, agents)
need a "stop" signal that arrives in seconds and that they can read on-chain.

## How it works

1. The StockGuard worker compares NAV (Coinbase Tokenized Stocks API) with the deepest Base DEX pool every minute and
   confirms a ±2% gap on two consecutive checks.
2. It calls `StockGuardRegistry.reportMarket()` on Base Sepolia, which emits `DepegAlertEmitted`.
3. `DepegSentinelRSC` on Reactive Lasna is subscribed to that event. `react()` checks chain, emitter, topic and threshold,
   then requests a callback.
4. The Reactive callback proxy calls `triggerCircuitBreaker()` on the registry. The registry only accepts callbacks from
   the proxy **and** only when the proxy-injected sender is our own sentinel, so another RSC cannot trip it.
5. Any contract reads `isHealthy(asset)` before lending, minting or swapping.

## Why Reactive does real work here

Without Reactive, step 3–4 would be a server we run and you trust. With Reactive, the decision is a public contract and
the breaker trips even if our worker goes offline after reporting.

v2 closes the remaining gap: a dead reporter used to look like a calm market (`isHealthy` stays true while the data goes
stale). `StockGuardSentinelV2` counts Reactive Cron ticks on Lasna and resets the count on every `MarketReported` from
the registry. After `maxSilentTicks` ticks with no report it requests a breaker callback for every watched asset. So the
"stop" signal no longer depends on our server being alive, which is exactly the part a keeper bot cannot give you.

## Deployed contracts

| Contract | Chain | Address |
| --- | --- | --- |
| StockGuardRegistry | Base Sepolia (84532) | [`0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4`](https://sepolia.basescan.org/address/0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4) |
| **StockGuardSentinelV2** (active: depeg + watchdog) | Reactive Lasna (5318007) | [`0x7e663F6E50EdDF4743228bCBDb621dB722f95C72`](https://lasna.reactscan.net/address/0x7e663F6E50EdDF4743228bCBDb621dB722f95C72) · [source, Exact Match](https://repo.sourcify.dev/5318007/0x7e663F6E50EdDF4743228bCBDb621dB722f95C72) |
| DepegSentinelRSC (v1, retired Nov 28; used for the depeg drills below) | Reactive Lasna (5318007) | [`0xdF847EF0e8454362EaB6F5F4c2b0E235580739DE`](https://lasna.reactscan.net/address/0xdF847EF0e8454362EaB6F5F4c2b0E235580739DE) |
| GuardedVault (example consumer) | Base Sepolia (84532) | [`0xe7F8abb356debAD44462fcf1e0B597C4CFFfDA06`](https://sepolia.basescan.org/address/0xe7F8abb356debAD44462fcf1e0B597C4CFFfDA06) |

All contracts are source-verified on Sourcify (Base Sepolia 84532, Lasna 5318007). The registry accepts exactly one
reactive sender; it was switched from v1 to v2 with `setReactiveSender`
([`0x9568448b…2395`](https://sepolia.basescan.org/tx/0x9568448bf7efaddde5e83c8cbac68d6b0cf598a80e268c26383917cc171b2395)),
so v1 can no longer touch the registry.

## Full loop transaction hashes (fire drill — synthetic price on testnet)

| Step | Tx |
| --- | --- |
| Origin: `reportMarket` → `DepegAlertEmitted` (Base Sepolia) | [`0xf91afac1…a3dc7`](https://sepolia.basescan.org/tx/0xf91afac1dcff5b7d80173462cb9ff8228113c45caf05f8d84d3df5cbdf0a3dc7) |
| Reactive: `react()` → `SentinelFired` + callback request (Lasna) | [`0x08418cdd…cb133`](https://lasna.reactscan.net/tx/0x08418cdddb59a1217e6f1098d0469755af2188c84b409c0aaf23b758ff9cb133) |
| Destination: `triggerCircuitBreaker` (Base Sepolia) | [`0x1cbec3e9…7611`](https://sepolia.basescan.org/tx/0x1cbec3e9c9bb58c150f2f309eeb5fc30e901bd9455dfe727c8ee6d763f6b7611) |
| Breaker cleared afterwards (`clearCircuitBreaker`) | [`0xefe27455…aa1f`](https://sepolia.basescan.org/tx/0xefe274559cfb52512ab9f094a9cb583ce4a2ba88f4a76dfbb607b9eb1076aa1f) |
| Measured latency | origin → breaker **1 s** (Base Sepolia block timestamps, 1-second resolution). The Lasna hop is shown by block, not seconds, because two chains' clocks are not comparable to the second. |

These come from `npm run drill -- --symbol AAPLc --bps 350` (also saved in `.data/drills.jsonl`). The DEX price in a drill is synthetic and labelled as such.

## Measured latency: 5-round drill series (Nov 27 UTC)

Five full loops back to back on AAPLc (synthetic −3.50%, 60 s apart). Every round starts from a healthy asset, and after
the breaker trips it is restored with a real-price report and cleared, so no round inherits the state of the one before.
All rounds are labelled **DRILL** on-chain and in the app.

| # | Origin `reportMarket` (Base Sepolia) | `react()` (Lasna) | `triggerCircuitBreaker` (Base Sepolia) | Chain time | Blocks | Stopwatch |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | [`0x580b69c1…c475`](https://sepolia.basescan.org/tx/0x580b69c14a9fdd189cd014d0c29035c0d85cc3d99d285bebfa74677d63a5c475) | [`0x3f2dc760…b9b6`](https://lasna.reactscan.net/tx/0x3f2dc760753162f722f5b7a01f10efd9212e4a2e84aaeb1bfbc5a8e1604eb9b6) | [`0xa9dde251…ad79`](https://sepolia.basescan.org/tx/0xa9dde2517361812631d25901f01d224b81ec397395d619e049a6076f887aad79) | 2 s | 9 | 1.3 s |
| 2 | [`0xf8a712b2…3ab0`](https://sepolia.basescan.org/tx/0xf8a712b24972006846cb4b75f20874039793316ddb7d5bcb5ca6ff4c4ea93ab0) | [`0x4276b2f5…ff56`](https://lasna.reactscan.net/tx/0x4276b2f564d82a2907f67aa8f3778243727835c41bcbe3e2d9d7350260ecff56) | [`0xfc958b21…a648`](https://sepolia.basescan.org/tx/0xfc958b21fd6133ca7937174a994944a84eceaad6c64754157088c1be3fbda648) | 1 s | 5 | 1.3 s |
| 3 | [`0x31ed63a5…b01c`](https://sepolia.basescan.org/tx/0x31ed63a5f03b7214a70353dc823e0eaa98b3463a5debd8134b54c865a3dbb01c) | [`0x3eaad27d…9ceb`](https://lasna.reactscan.net/tx/0x3eaad27d80be59ea3a376eae59f9ca9e2c02bc6b216491ba7a91961079729ceb) | [`0xfd579d0a…fee0`](https://sepolia.basescan.org/tx/0xfd579d0ae929a5834a9caa51a853de6eede613111c718b233997128b68fcfee0) | 2 s | 8 | 2.5 s |
| 4 | [`0x37c640f9…10b1`](https://sepolia.basescan.org/tx/0x37c640f92b64520de6d7b6da8f31b2994cf09500a9c12a6f60b8a7b0b86110b1) | [`0xfa786cd9…fb8e`](https://lasna.reactscan.net/tx/0xfa786cd9579bbfe4d033660016f63dc6d3c979be62a27d8d149b6c2cdd43fb8e) | [`0x7c789c1d…49a7`](https://sepolia.basescan.org/tx/0x7c789c1de29712a46189a0cca2b8c9f57b5f2f644aa304110f20a142164149a7) | 2 s | 8 | 2.5 s |
| 5 | [`0xa19a05f4…7f5c`](https://sepolia.basescan.org/tx/0xa19a05f48fbd4e9c6965769b3711f1c505fd9125dc54ab59d7510b4001dc7f5c) | [`0x13ada450…4e25`](https://lasna.reactscan.net/tx/0x13ada45006f6daa64070055d488cbf2bcfcc62a65a4b3dce8ea122dba6554e25) | [`0x3e8fe9e6…517d`](https://sepolia.basescan.org/tx/0x3e8fe9e68f991913801bc237beea536ceb511e397fc8ae0fc84b7fafb84f517d) | 1 s | 6 | 1.3 s |

| Origin report → breaker | Median | Min | Max |
| --- | --- | --- | --- |
| Chain time (Base Sepolia block timestamps, 1 s resolution) | **2 s** | 1 s | 2 s |
| Blocks | 8 | 5 | 9 |
| Stopwatch (our worker, see note) | 1.3 s | 1.3 s | 2.5 s |

**5 of 5 rounds completed; every callback landed within 2 s of chain time.** Across all 6 recorded drills (this series plus the single drill
above) the median is 1.5 s and the maximum 2 s of chain time.

How to read the two figures:
- *Chain time* is the gap between the origin block and the callback block on the same chain, so it is the number to quote.
- *Stopwatch* starts when our worker receives the origin receipt (the origin is already mined) and polls the breaker
  flag a little over once a second, so it can read shorter than chain time and is only accurate to about one poll. The real
  market events below were timed from *sending* the report, which adds the origin's own inclusion time; that is why
  they read about 4 s.
- The Lasna hop is shown by transaction only: two chains' clocks are not comparable to the second.

Reproduce: `cd apps/worker && npx tsx --env-file-if-exists=../../.env src/latency-drill.ts --symbol AAPLc --bps 350 --rounds 5 --gap 60`
(prints this table and saves it to `.data/latency-stats.md`; each round is appended to `.data/drills.jsonl`).

## Full loop on a real market event (live data, testnet breaker)

On 2026-11-23 17:43 UTC (US session) MSTRc's Base DEX price (Uniswap pool, $98.1k liquidity) was $87.26 against a NAV
of $85.20 (**+2.41%**), confirmed on two consecutive checks. No synthetic input: the same worker that posts the public
Telegram alerts reported it, the sentinel reacted, and the breaker tripped. Four minutes later the gap was back to +0.83%
and the breaker was cleared automatically.

| Step | Tx |
| --- | --- |
| Origin: `reportMarket` (+241 bps) → `DepegAlertEmitted` (Base Sepolia) | [`0x0469e2ea…60f6fb`](https://sepolia.basescan.org/tx/0x0469e2ea5ab6cd7eb9a69da23f3bf1773cc626cdcc54ef89b9d9fa74de60f6fb) |
| Reactive: `react()` → `SentinelFired` + callback request (Lasna, block 9,073,311) | [`0xef62524e…b5f732`](https://lasna.reactscan.net/tx/0xef62524eaa3bd45009f8de6c581425ee26567fe5eff61237a6bf83a920b5f732) |
| Destination: `triggerCircuitBreaker` (Base Sepolia) | [`0xb56ac62d…2daae4`](https://sepolia.basescan.org/tx/0xb56ac62ddf5ddf793b04caa221e645a9d613fe5bfcd5389124125d44922daae4) |
| Recovery report (+0.83%) | [`0x0995ebfb…8063d6`](https://sepolia.basescan.org/tx/0x0995ebfbba02d287d30ede59e70140b7383392a9aa09f46b27c4706dee8063d6) |
| Breaker auto-cleared (`AUTO_CLEAR_BREAKER=true`) | [`0x523042b2…f0063d`](https://sepolia.basescan.org/tx/0x523042b2978f0825c97d4ba703b2aaa0ac65d426930e78b13ab5dcd15ef0063d) |
| Observed latency | The worker saw the breaker active **about 4 s** after sending the report (worker clock). |

The Lasna transaction's log carries `chainId 84532`, emitter = our registry and topic1 = the MSTRc token address
(`0xb200…883d`), so it can be matched to the origin event by anyone. Matching alert and recovery messages are in the public
Telegram channel.

## Second real event, after the US close (live data, testnet breaker)

On 2026-11-24 02:26 UTC, after the US close, the NAV was frozen and MSTRc's Base DEX price drifted **+2.30%** above it
(peaking at +2.83% while the breaker was active). Same worker, same sentinel, no manual step. The gap closed to +0.79%
27 minutes later and the breaker was cleared automatically.

| Step | Tx |
| --- | --- |
| Origin: `reportMarket` (+230 bps) → `DepegAlertEmitted` (Base Sepolia) | [`0xd723b103…ade882`](https://sepolia.basescan.org/tx/0xd723b10399e1114dfcda40fe688762fcff9f7f2fa83b36b9f8c0008276ade882) |
| Reactive: `react()` → `SentinelFired` + callback request (Lasna, block 9,102,904) | [`0x45ba993e…9e3172b`](https://lasna.reactscan.net/tx/0x45ba993e7f5d4a661ba544d965a278e1fa66616137c9dca0f2c83601d9e3172b) |
| Destination: `triggerCircuitBreaker` (Base Sepolia) | [`0xfa64547b…68d424`](https://sepolia.basescan.org/tx/0xfa64547bc2969e8afb716523a4876f1de5151725891c7392358fef03fc68d424) |
| Recovery report (+0.79%) | [`0x2d9f1437…376e55`](https://sepolia.basescan.org/tx/0x2d9f14378f813c65a055e35eeef2791a72199e2ac0d8114fb7ac787cf2376e55) |
| Breaker auto-cleared | [`0xfdefc4b7…a30d74`](https://sepolia.basescan.org/tx/0xfdefc4b718ac417184a74e3e2db37fe06ec6c150745fd0d06f865aee28a30d74) |
| Observed latency | Breaker active **about 4 s** after the report (worker clock: 02:26:51.6 → 02:26:55.2 UTC). |

This is the case the project exists for: outside market hours the reference price cannot move, so only the DEX side can
drift, and an LP or lending protocol has no live NAV to fall back on.


## Two more real events, Dec 3 (live data, testnet breaker)

Both happened with the US market closed, on MSTRc's Aerodrome pool (about $372k liquidity). Same path as above:
confirmed on consecutive checks → `reportMarket` → `DepegAlertEmitted` → the sentinel's callback trips the breaker → the
real price comes back and the breaker clears. No drill input.

| Time (UTC) | Step | Tx |
| --- | --- | --- |
| 09:56:14 | `DepegAlertEmitted`, −3.98% vs NAV | [`0xe1e2fbd4…0d88`](https://sepolia.basescan.org/tx/0xe1e2fbd4b7e46ab1e0d1500ab4f3b00f042895f201f796910e484aafe5ac0d88) |
| 09:56:15 | `CircuitBreakerTriggered` (1 s later) | [`0x0924d48e…46a2`](https://sepolia.basescan.org/tx/0x0924d48ef5425f6d9421c1d6e843d6a32f92bf5c74d340da442963fac05046a2) |
| 10:03:15 | `CircuitBreakerCleared` (back near NAV, +0.06%) | [`0xa0876174…6fc4`](https://sepolia.basescan.org/tx/0xa0876174870ed94470958baa17b7d647fddb43ce92aa54de77f32417a8c06fc4) |
| 12:12:18 | `DepegAlertEmitted`, −2.09% (peak −4.11%) | [`0x3d254ebe…0f67`](https://sepolia.basescan.org/tx/0x3d254ebeae04a325d4a584c0eb90d5fc9d515aa919a91e009e507f63d7900f67) |
| 12:12:19 | `CircuitBreakerTriggered` (1 s later) | [`0xf7dd0b9e…d9a2`](https://sepolia.basescan.org/tx/0xf7dd0b9e8ab7350b5c522504f072cb6fe97276fba8db0a2b0dbced79cdafd9a2) |
| 12:17:21 | `CircuitBreakerCleared` (−0.46%) | [`0x1bf1685c…86c3`](https://sepolia.basescan.org/tx/0x1bf1685cc8f2a484d23fe481e8f077d762705129098169b6525b62a9e41d86c3) |

## Fifth real event, Dec 4: a premium on INTCc (still held)

First real event on a second asset, and the first premium (token above NAV) since Nov 24: INTCc on its Aerodrome pool
(about $232k liquidity), US market closed. The gap kept widening after the trip (peak +6.11%), so the breaker held
for 11 h 27 min and auto-cleared only after the US open brought the price back near NAV (+0.91%, about 16:22 UTC).
Holding through the whole gap is the intended behaviour.

| Time (UTC) | Step | Tx |
| --- | --- | --- |
| Dec 4 04:54:55 | `DepegAlertEmitted`, +2.01% vs NAV | [`0x13a3a9f5…36b2`](https://sepolia.basescan.org/tx/0x13a3a9f53cffbce776deb670230e5fe3f4b2c5aeb6b793e789b345f95aca36b2) |
| Dec 4 04:54:56 | `CircuitBreakerTriggered` (1 s later) | [`0xc7b35bfb…b4e0`](https://sepolia.basescan.org/tx/0xc7b35bfb0e2958dfb6672ccded599c22758641c2266569f34ecc508de9d9b4e0) |

Every registry event can be listed with `node scripts/onchain-incidents.mjs`. On Base Sepolia that shows 5 real depegs
(MSTRc Nov 23, Nov 24, Dec 3 ×2, each tripped and cleared; INTCc Dec 4, held 11 h 27 min and cleared), plus the drills documented in this file: 7 synthetic depegs on AAPLc
(Nov 22, Nov 27) and the watchdog drill of Nov 28 (breaker tripped with 0 bps on both assets when reports stopped).

## The breaker stops money at a consumer contract (GuardedVault, Nov 27 drill)

[`GuardedVault`](https://sepolia.basescan.org/address/0xe7F8abb356debAD44462fcf1e0B597C4CFFfDA06) is an example lending-style consumer on Base Sepolia
(deploy tx [`0x2bb81f2a…5952`](https://sepolia.basescan.org/tx/0x2bb81f2ac2bf1129cda04ae01a10bff9d80fe60550960e39493aa0b6df765952)). Its whole
integration is one modifier that calls `isHealthy(asset)` on the registry, and it fails closed if the registry cannot be
read. The drill below ran end to end on AAPLc: accepted → refused → accepted. The depeg in step B is **synthetic (DRILL)**;
GuardedVault only keeps a ledger, no tokens move.

| Step | Event | Tx |
| --- | --- | --- |
| A. `tryDepositCollateral` while healthy | CollateralAccepted | [`0x1d601c26…d7c0`](https://sepolia.basescan.org/tx/0x1d601c26b8d38f878e8a24e32ef80cf7654d8d08915c4292d418cd21845ed7c0) |
| B. DRILL `reportMarket` (synthetic −3.50%) | DepegAlertEmitted | [`0x19cae295…8524`](https://sepolia.basescan.org/tx/0x19cae29546d7bfebbf574c63233739bafcaeade949b4778eaa47a3af9b038524) |
| B. Reactive callback `triggerCircuitBreaker` | CircuitBreakerTriggered | [`0x764362d5…de9f`](https://sepolia.basescan.org/tx/0x764362d56b3ff13c016005af0218b717fbd8f5f66b063fd54d696a663acede9f) |
| C. `tryDepositCollateral` while the breaker is on | **CollateralRefused** | [`0x1646ef86…ea12`](https://sepolia.basescan.org/tx/0x1646ef86dfdcaf32bd5969e832de9a8548ad5f16fc678927f87ea7e109b3ea12) |
| D. Real-price `reportMarket` (grade back to A) | MarketReported | [`0x87508f9e…ae93`](https://sepolia.basescan.org/tx/0x87508f9eb5da6b5ee0b8918aceb6f73af3bdc67fd6b1c74d1b1dc12dbf19ae93) |
| D. `clearCircuitBreaker` (owner) | CircuitBreakerCleared | [`0xb3ef089c…3ff9`](https://sepolia.basescan.org/tx/0xb3ef089cba3582554af86c6febc8524dd1b73ff0249859c03222edcbe4c03ff9) |
| D. `tryDepositCollateral` after clear | CollateralAccepted | [`0x42abfee0…13d0`](https://sepolia.basescan.org/tx/0x42abfee086124a7fd6bae4daffea956be27612ff20d6afe8a6e42aa3d37313d0) |

Reproduce: `cd apps/worker && npx tsx --env-file-if-exists=../../.env src/vault-drill.ts --vault 0xe7F8abb356debAD44462fcf1e0B597C4CFFfDA06 --symbol AAPLc --bps 350`
(results in `.data/vault-drills.jsonl`).

## Reporter goes silent: Reactive fails closed (watchdog drill, Nov 28 UTC)

Setup: v2 watches AAPLc and MSTRc, Cron1000 (about every 17 min), `maxSilentTicks = 3`. We stopped the worker
(`pm2 stop sg-worker`) and did nothing else. No synthetic price, no manual call: the only inputs were Reactive's own
Cron ticks and the absence of reports.

| Step | Chain | Tx |
| --- | --- | --- |
| Last report before the silence | Base Sepolia | [`0x3151d292…0e16`](https://sepolia.basescan.org/tx/0x3151d292ae8aa9ba2bb3e4f69e70156a079db46a12e23cc26e0c4cb2c1cc0e16) |
| `WatchdogFired` (no report for 3 ticks) | Reactive Lasna | [`0xb01d3695…ca80`](https://lasna.reactscan.net/tx/0xb01d3695e14d60a951043a0bd8ff172248aeb6cbbac6574108327460d0f4ca80) |
| Breaker tripped, AAPLc (`depegBps` 0) | Base Sepolia | [`0x76994a05…81b8`](https://sepolia.basescan.org/tx/0x76994a0521c95f120a565c4412989c2fcc55b012f4eba10994db3894246181b8) |
| Breaker tripped, MSTRc | Base Sepolia | [`0x7ea9eb78…2034`](https://sepolia.basescan.org/tx/0x7ea9eb7858022867a394e30fe4f98a0caea85f514cf86c15b0b73cf5aeb72034) |
| GuardedVault deposit **refused** | Base Sepolia | [`0xc587c201…2bee`](https://sepolia.basescan.org/tx/0xc587c201aa999526139ed89863e72724699b689fa1d980ad4c22ad6e43b02bee) |
| Restore AAPLc: real-price report + clear | Base Sepolia | [`0x1949b0b2…5cde`](https://sepolia.basescan.org/tx/0x1949b0b25d6956e1f8a64d0afd537e58e1f8ec30c461bea21eb3b34ad84b5cde) · [`0xb6326605…90f0`](https://sepolia.basescan.org/tx/0xb6326605cf65ac9a2309de2c7bb7b701b1a5b1162027dcfccb4a979e90c290f0) |
| Restore MSTRc: real-price report + clear | Base Sepolia | [`0x07adb993…f97e`](https://sepolia.basescan.org/tx/0x07adb993a7276996527369f22dc0f55e3dd81e099ddb009321481636abd8f97e) · [`0x4722766e…3901`](https://sepolia.basescan.org/tx/0x4722766eafe31a3b629aa5b93aced5d6d8455cfc70808bf6117dfa9496893901) |

**Silence → breaker: 50 min 43 s** (Base Sepolia block timestamps). This is by design, not a delay: 3 ticks of about
17 min means between about 34 and 51 min depending on where in the tick cycle the last report landed, and this run was near
the upper end. A tighter bound is one owner call away (`setWatchdog(true, CRON100_TOPIC_0, n)`, about 2 min per tick) at a
higher lREACT cost. Depeg alerts still trip in about 2 s; the watchdog is the backstop for a dead reporter, not the fast path.

It also fired once unplanned, which is the better test. After the drill restored both assets we left the worker stopped
for about 90 minutes by mistake. The watchdog re-armed on the restore reports and tripped both breakers again, with
nobody watching. We found them tripped and cleared them
([`0x57556eba…9709`](https://sepolia.basescan.org/tx/0x57556eba84b223e9ecfeefd8088ba4e2e0c2c9e35f3ca0f92ab4dedd4e9e9709),
[`0x7a84b389…c492`](https://sepolia.basescan.org/tx/0x7a84b389590b48e6f8556808f90bde83cb1dd672475ae0de3e51ad231c72c492)).

Cost: Cron ticks are billed even when `react()` does nothing. v2 is funded on Lasna and topped up as needed; the watchdog
can be switched off with one owner call (`setWatchdog(false, …)`) without touching the depeg path.

Reproduce: `pm2 stop sg-worker`, then `cd apps/worker && npx tsx --env-file-if-exists=../../.env src/watchdog-drill.ts --vault 0xe7F8abb356debAD44462fcf1e0B597C4CFFfDA06`
(waits for the trip, checks `depegBps` 0, tries a vault deposit, restores and clears; results in `.data/watchdog-drills.jsonl`).
Start the worker again afterwards.

## Reproduce it

- Deploy all three contracts from scratch: [`docs/DEPLOY.md`](DEPLOY.md) (burner wallet, faucets, `forge create` for the registry and the sentinel, `npm run onchain:setup`, about 30 minutes).
- Run the full loop yourself: `npm run drill -- --symbol AAPLc --bps 350 --clear` prints the origin, Lasna and destination transactions and the measured latency.
- Measure it over several rounds: `cd apps/worker && npx tsx --env-file-if-exists=../../.env src/latency-drill.ts --symbol AAPLc --bps 350 --rounds 5` (restores and clears between rounds, prints median/min/max).
- Watch the breaker stop a deposit: `cd apps/worker && npx tsx --env-file-if-exists=../../.env src/vault-drill.ts --vault <GuardedVault> --symbol AAPLc --bps 350`.

## Tests

`cd contracts && forge test` — 52 tests, including 14 for the v2 watchdog (tick counting, one trip per silence, re-arm on
report, wrong Cron source ignored, enable/disable re-subscribes, old v1 sender rejected by the registry), and an end-to-end test of report → react → callback → breaker, foreign-RSC
rejection, cooldown, callback-debt payment, and GuardedVault (accepts when healthy, refuses when tripped, fails closed
when the registry cannot be read).

## Links

- Repo: https://github.com/kailog-dev/stockguard (public, MIT)
- Demo video (2:51): https://youtu.be/vCOzmeiQNus
- Watchdog drill video (1:03): https://youtu.be/FVRd9YFdoyE (X post: https://x.com/kailog_dev/status/2127265110276403341)
- Live board: https://stockguard.dev
