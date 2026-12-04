# SwapCheck deployments (Base Sepolia, chain 84532)

Deployed Dec 4 2026 with `contracts/script/eth/DeploySwapCheck.s.sol` (17 txs, 0.000023 ETH total).
Uniswap v4 addresses are the official Base Sepolia deployments from developers.uniswap.org.

| Contract | Address |
| --- | --- |
| StockGuardHook (beforeSwap only; address ends in `0080`) | [`0x383ce5670C25933251abd94eDa310855d5d80080`](https://sepolia.basescan.org/address/0x383ce5670C25933251abd94eDa310855d5d80080) |
| StockGuardRegistry (pre-existing) | [`0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4`](https://sepolia.basescan.org/address/0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4) |
| Uniswap v4 PoolManager | `0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408` |
| Uniswap PoolSwapTest (router used for demo swaps) | `0x8B5bcC363ddE2614281aD875bad385E0A785D3B9` |
| tUSDC (testnet only) | `0x876ea37275003adbAb11A65334E957eE47c33ffC` |
| tMSTRc (testnet only, gated by the live MSTRc verdict) | `0xaBA5b7efB5CC5DEd3C1D1e064B37f1Ef01ce08bC` |
| tINTCc (testnet only, gated by the live INTCc verdict) | `0xf866c0362AFf1c463D44F4C24406580b0046dE8a` |

Test tokens have no value. Each pool is gated by the registry verdict of the REAL Coinbase tokenized stock it mirrors
(MSTRc `0xb200…883d`, INTCc `0xB200…dFBc`). Nothing here is a trading venue for real stock tokens.

## Demo transactions (real verdicts, no drill input)

| When (UTC) | Pool | Result | Why | Tx |
| --- | --- | --- | --- | --- |
| Dec 4 ~15:55 | tUSDC/tINTCc | Refused | `BreakerActive(INTCc, 201 bps)`: the real INTCc breaker tripped at 04:54 UTC on a +2.01% premium was still on | [`0x2e49344f…b910`](https://sepolia.basescan.org/tx/0x2e49344f768487ff5045194034be973a13d6bd55eec04bcd7806a6b5ea75b910) |
| Dec 4 ~18:34 | tUSDC/tINTCc | Would refuse (eth_call) | `StatusStale(INTCc, 7914 s, 1800 s)`: after recovery INTCc had no heartbeat; the hook treats silence as unsafe | — |
| Dec 4 18:39:57 | tUSDC/tMSTRc | Allowed | Grade A, gap 3 bps, last report 198 s old; `SwapChecked` event emitted | [`0x060a859b…3a9d`](https://sepolia.basescan.org/tx/0x060a859bb3aebe886abf111c42a4dba7c3e9780e6d94e619698cb9765d443a9d) |

How to reproduce the refusal reason: `cast run <tx> --rpc-url <base-sepolia>` shows the hook reverting with
`0xfafc3d86` = `BreakerActive(address,uint256)`, wrapped by the PoolManager in `WrappedError`.

## Found while deploying

The hook's fail-closed rule caught a gap in our own keeper: it only reported MSTRc and INTCc on-chain when something
was wrong, so a healthy asset looked "stale" to the hook (last MSTRc report was 27.5 h old). Fixed by adding both to
the keeper heartbeat (every 15 min, only while the price is normal). The hook did exactly what it should: no fresh
data, no swap.
