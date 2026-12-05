# Uniswap developer feedback — StockGuard SwapCheck (ETHGlobal Agentic Markets, Dec 2026)

What we built: `StockGuardHook`, a Uniswap v4 hook (beforeSwap only) that refuses swaps in tokenized-stock pools when
the stock is off NAV, its circuit breaker is tripped, or its data is stale. Built on `Uniswap/v4-core` (pinned at
`bea7f6d`), tested against the real `PoolManager`, deployed on Base Sepolia with the official test routers.
Code: `contracts/src/eth/StockGuardHook.sol`, tests: `contracts/test/eth/StockGuardHook.t.sol`,
addresses and txs: `docs/ethglobal/DEPLOYMENTS.md`.

## What worked well
- The v4 deployments page lists Base Sepolia including `PoolSwapTest` and `PoolModifyLiquidityTest`. Having official
  test routers on testnet meant we could deploy, add liquidity and swap in one Foundry script without writing a router.
- `WrappedError` (ERC-7751) keeps the hook's own revert reason. `cast run <tx>` showed our `BreakerActive(asset, bps)`
  inside the wrapper, which made the refused swap easy to prove on-chain.
- The hook interface is small. Implementing `IHooks` directly with only `beforeSwap` enabled was straightforward, and
  `Hooks.validateHookPermissions` caught a wrong deploy address immediately in tests.

## Friction we hit
1. **Compiler pin.** `PoolManager.sol` uses `pragma solidity 0.8.26` (exact). Our repo was pinned to 0.8.29, so testing
   against the real PoolManager meant removing our global pin and letting Foundry pick per import graph. A note in the
   README ("tests that import PoolManager need 0.8.26") or a prebuilt artifact would save time.
2. **Hook address mining.** The salt search (`HookMiner`) lives in v4-periphery. Projects that only depend on v4-core
   end up rewriting it. A short snippet in the v4-core docs, or a tiny standalone package, would help.
3. **Refused swaps in wallets and CLIs.** When a hook refuses, `eth_estimateGas` fails, so wallets and `cast send` show a
   generic error unless you force a gas limit. We decoded `WrappedError` by hand in our demo page. A docs snippet for
   decoding it with viem/ethers (outer wrapper → inner hook error) would make "a hook said no" much clearer to users.
4. **Checksums on the deployments page.** Some addresses are shown lowercase. Pasting them into Solidity fails the
   checksum check until you convert them. Checksummed addresses (also in the deployments JSON) would avoid this.
5. **Interface allowlist for gating hooks.** It is not clear how a beforeSwap hook that sometimes refuses (by design,
   fail closed) is treated by the interface and routing allowlist. A sentence on what reviewers look for would help.

## One suggestion
A documented pattern for "pre-trade check" hooks (read an external verdict, refuse with a typed reason, expose a
`preview()` view so agents and UIs can ask before signing) would fit agent-driven trading well. We think safety hooks
like this are a natural v4 use case for RWA and tokenized-stock pools.
