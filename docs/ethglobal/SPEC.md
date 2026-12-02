# StockGuard Pre-Swap Check — ETHGlobal Agentic Markets spec

Status: plan written before the event (Dec 2, 2026). Build window: Dec 3 – Dec 6, 2026.
Track: Continuity (extending an existing open-source project).

## One line

Before an agent or a swap trades a tokenized stock, it asks StockGuard whether the price is safe to act on. If the answer is no, the trade does not happen.

## Problem

Tokenized stocks trade 24/7 on Base, but the real stock market closes at night and on weekends. When it is closed, the token price can drift far from the real share value (NAV), and pools can be thin. Price oracles return a number. Nothing on-chain tells an agent whether that number is safe to trade on right now.

## What already exists (pre-existing work, before Dec 3)

Tagged in git as `pre-ethglobal`.

| Part | What it does |
| --- | --- |
| Worker + API (`apps/worker`, `apps/api`) | Compares each tokenized stock's NAV with its live DEX price; grades A / B / C / Critical; flags market-closed and stale NAV |
| Web board (`apps/web`) | Public board, incidents, checker |
| `StockGuardRegistry` (Base Sepolia) | On-chain status per asset; `isHealthy(asset)` |
| Reactive sentinel v2 (Lasna) | Watchdog that reacts if the keeper stops updating |
| `GuardedVault` | Example consumer that refuses deposits for unhealthy assets |
| `/api/agent/risk` | Paid agent endpoint (x402, $0.001 per call, Base Sepolia) |
| X Layer circuit work (`apps/worker/src/xl`) | Built for a separate program; not part of this submission |

## What is new in this hackathon

### 1. Uniswap v4 hook: `StockGuardHook` (core)
- `beforeSwap` reads `StockGuardRegistry.isHealthy(stockToken)` for the pool's stock-token side.
- Unhealthy → revert with a readable reason (`StockGuard: asset not healthy`).
- Fail closed: if the registry has no fresh status for the asset, the swap is refused.
- Deployed on a testnet where Uniswap v4 is deployed (Base Sepolia preferred; confirm addresses from Uniswap docs on Dec 3).
- Test tokens stand in for real stock tokens on testnet. The registry status for each test token mirrors the live StockGuard verdict for a real asset; this mapping is stated in the README and on screen.

### 2. Agent demo: ask → check → trade or refuse
- A small agent script:
  1. finds StockGuard's verdict by ENS name (see 3),
  2. calls the paid risk endpoint (x402) for detail,
  3. gets a quote (Uniswap API, read-only),
  4. proceeds on testnet only when the verdict is healthy; otherwise refuses and logs why.
- No mainnet swaps. No real funds moved.

### 3. ENS: find the verdict by name
- A name for StockGuard with one subname per tracked asset (for example `aaplc.<name>.eth`).
- Text records hold: status, gap in bps, market-closed flag, updated-at, registry address.
- Records update only when the status changes (keeps gas low).
- Network: Sepolia if the ENS prize allows testnet; otherwise decide on Dec 3.

### 4. MCP tool (stretch)
- Expose `stockguard_check(symbol)` as an MCP tool so any MCP-capable agent can call the same check.

### 5. Hedera (only if the published prize fits)
- Publish each verdict change to a Hedera Consensus Service topic as a tamper-evident log.

## Acceptance criteria

- [ ] Hook unit tests: healthy swap passes, unhealthy swap reverts, missing status reverts.
- [ ] Hook deployed on testnet with at least one healthy swap tx and one refused swap tx.
- [ ] Agent script run recorded: one proceed, one refuse (refuse case labelled DRILL if induced).
- [ ] ENS records resolve to the current verdict with no hard-coded values.
- [ ] README section "Pre-existing vs new" and `AI_USAGE.md` complete.
- [ ] Demo video 2–4 min, 1080p, own voice.

## Day plan (Vancouver time)

| Day | Work |
| --- | --- |
| Dec 3 | Confirm prize rules in Discord; v4 hook + tests; small commits |
| Dec 4 | Testnet deploy; agent script; ENS records |
| Dec 5 | Polish, README, AI_USAGE, record video; (MCP / Hedera only if time) |
| Dec 6 09:00 | Submission deadline (finish on Dec 5 night) |

## Rules we follow

- Read-only for users: no trading or custody features in the product. Demo swaps are testnet only.
- No token. No traction tricks.
- Honest status: partners are listed as "integration in progress" until live calls are seen.
- Small, frequent commits from the start of the event.
