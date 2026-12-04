# Base Stocks Maxxing — submission draft

Recommended track: **Programmable Stock Markets** (the on-chain breaker any contract can read).
The x402 agent endpoint is the supporting "agentic" angle; mention it, don't switch tracks for it.

## X post (submission) — edit the numbers before posting

> Tokenized stocks on Base trade 24/7. Their NAV doesn't.
>
> StockGuard watches Coinbase tokenized stocks on Base, flags when the DEX price drifts from NAV, alerts on Telegram,
> and keeps an on-chain breaker any contract can read. A @0xReactive watchdog fails closed if updates stop.
>
> Live: https://stockguard.dev · Code: https://github.com/kailog-dev/stockguard
> Demo (2:51): https://youtu.be/vCOzmeiQNus
> <N> visitors / <N> alert subscribers in <N> days.
>
> @buildonbase #StocksMaxxing

## Links

- Live board: https://stockguard.dev
- Demo video (2:51): https://youtu.be/vCOzmeiQNus
- Code (MIT): https://github.com/kailog-dev/stockguard
- Alerts: https://t.me/stockguard_live
- Build log: https://x.com/kailog_dev

## Form answers

**What does it do?**
A live integrity monitor for Coinbase tokenized stocks on Base: NAV vs deepest DEX pool, premium/discount, liquidity and
plain-English risk notes; depeg alerts on Telegram; an on-chain breaker (`isHealthy(asset)`) other contracts can read;
a pay-per-call x402 endpoint for agents; and an "is this the official token?" checker.

**Who is it for?**
Non-US holders of tokenized stocks, protocols that accept them as collateral, and trading agents that need a
pre-trade sanity check.

**Traction** (fill from `.data/usage/*.json`, Telegram member count, x402 receipts)
- Daily unique visitors: …
- Telegram channel members: …
- Paid agent calls (x402): …
- Real alerts posted: 5, each with an on-chain breaker trip about 1 s after the alert. MSTRc ×4, each auto-cleared on recovery: Nov 23 +2.41%, Nov 24 +2.30% (peak +2.83%), Dec 3 −3.98% and −2.09% (peak −4.11%). INTCc Dec 4 +2.01% premium (peak +6.11%), breaker held 11 h 27 min and auto-cleared after the US open. The last four with the US market closed; tx links in `docs/SUBMISSION_REACTIVE.md`. Drills (synthetic, labelled DRILL) are listed separately there and are not counted here.

**What is on-chain?**
StockGuardRegistry on Base Sepolia (`0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4`); StockGuardSentinelV2 on Reactive Lasna
(`0x7e663F6E50EdDF4743228bCBDb621dB722f95C72`), which trips the breaker on a confirmed depeg and also acts as a
watchdog: if the keeper stops reporting, assets fail closed (drill video: https://youtu.be/FVRd9YFdoyE). The first
sentinel (`0xdF847EF0e8454362EaB6F5F4c2b0E235580739DE`) is retired. User attestations carry a Base Builder Code
(ERC-8021); keeper transactions carry none.

**How does a protocol use it? (Programmable Stock Markets)**
One modifier. [`GuardedVault`](https://sepolia.basescan.org/address/0xe7F8abb356debAD44462fcf1e0B597C4CFFfDA06) on Base Sepolia accepts a tokenized stock as
collateral only while `isHealthy(asset)` is true, and fails closed if the registry cannot be read. Nov 27 drill on AAPLc
(synthetic depeg, labelled DRILL): deposit accepted [`0x1d601c26…d7c0`](https://sepolia.basescan.org/tx/0x1d601c26b8d38f878e8a24e32ef80cf7654d8d08915c4292d418cd21845ed7c0) → Reactive trips the breaker [`0x764362d5…de9f`](https://sepolia.basescan.org/tx/0x764362d56b3ff13c016005af0218b717fbd8f5f66b063fd54d696a663acede9f) →
deposit **refused** [`0x1646ef86…ea12`](https://sepolia.basescan.org/tx/0x1646ef86dfdcaf32bd5969e832de9a8548ad5f16fc678927f87ea7e109b3ea12) → real price reported and breaker cleared → deposit accepted [`0x42abfee0…13d0`](https://sepolia.basescan.org/tx/0x42abfee086124a7fd6bae4daffea956be27612ff20d6afe8a6e42aa3d37313d0).
Full table in `docs/SUBMISSION_REACTIVE.md`.

**Compliance**
StockGuard is read-only. It does not offer trading, routing or quotes for execution, and it states on every page and
alert that tokenized stocks are not offered to US persons.

## Ecosystem (honest status)

- BlazePhoenix: published a guide that names StockGuard as a third-party NAV reference. Live calls now show in
  `/api/usage` under the self-identified client `blazephoenix`: 535 calls Nov 30 – Dec 3 (102 / 185 / 159 / 89 per
  day). Nov 29 calls are excluded because our own tests ran that day; sample-code calls (`your-app`, `test`) are
  never counted.
- Stock Jar (Base, group gifts of tokenized stock): shipped all three suggestions from our feedback in the Stocks
  Maxxing group, including a "you're paying X% vs the real share" line. That line currently compares against Yahoo's
  last Nasdaq price (their own data, not StockGuard's). The builder said the market-closed flag is "exactly where the
  gap bites" and plans to evaluate StockGuard's per-symbol endpoint as a second source after the hackathon freeze.
  Not an integration yet.
- ETHGlobal Agentic Markets (Dec 3–6): building a pre-swap check (Uniswap v4 hook + agent flow) on top of the registry.

## Build in public — posts so far (newest first)

- Dec 3: Two real MSTRc depeg alerts while the US market was closed; testnet breaker tripped ~1s later and auto-cleared (video + tx links) — https://x.com/kailog_dev/status/2128501768585981989
- Dec 2: Joining ETHGlobal Agentic Markets; pre-swap safety check for agents and swaps — https://x.com/kailog_dev/status/2128247164619096498

- Dec 2: "435 listed, only 13 comparable (NAV + live DEX price)" + redesigned board — https://x.com/kailog_dev/status/2127899893364850739
- Nov 30: BlazePhoenix documents StockGuard as a third-party NAV reference (integration in progress) — https://x.com/kailog_dev/status/2127541002701525039 · https://blazephoenix.xyz/learn/stockguard-nav-reference/
- Nov 30: Watchdog drill video (fail closed via Reactive Cron) — https://x.com/kailog_dev/status/2127265110276403341

## Build in public — daily post ideas (25% of the score)

1. Day 1: "Building a NAV-vs-DEX monitor for Base tokenized stocks" + board screenshot.
2. Which stocks have no Base pool at all (data from the board).
3. Weekend observation: how far DEX prices drift while NAV is frozen (sparkline screenshot).
4. Why we don't alert on multiplier ≠ 1 tokens (honesty thread).
5. The Reactive fire drill: three tx links, 20-second screen recording.
6. First real alert (or "zero alerts this week — here's why that's good").
7. x402: an agent paying $0.001 for a check, with the receipt.
8. Numbers update: visitors, subscribers, alerts.
Keep every post factual. Never present a drill as a real depeg.
