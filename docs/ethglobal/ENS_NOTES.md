# ENS notes (workshop, Dec 4 2026)

Source: ETHGlobal Agentic Markets ENSv2 workshop, answers from Kevin (ENS Labs) in the session chat.

## Answers to our questions
- Prize network: Sepolia is OK. Mainnet gives extra points, but a strong project matters more.
- Text records: every update is an onchain tx, unless the names are offchain (CCIP-Read / ERC-3668 gateway).
- There is no single recommended pattern; be creative, but it must work.
- If anything credential-like is stored in ENS, defend against replay (someone copy-pasting a valid value to their own name).

## Standards mentioned
| Spec | What it is | Use for us |
| --- | --- | --- |
| ENSIP-25 | Text key `agent-registration[<registry>][<agentId>]` links a name to an agent in an onchain registry (e.g. ERC-8004) | Optional |
| ENSIP-26 | `agent-context` and `agent-endpoint[<protocol>]` (mcp, a2a, web) text records | Yes: publish StockGuard's API / MCP endpoint on the parent name |
| ENSIP-28 | Name-owned accounts with EIP-712 consent proofs | No |
| ENSIP-31 | `payment-preference` record (accepted assets and chains) | Maybe: x402 payment asset/chain |
| ERC-8048 | Onchain key-value metadata for token registries | No |

Explorer for testing: https://sepolia.explorer.ens.domains

## Design decision (draft)
- One parent name, one subname per tracked stock (e.g. `mstrc.<name>.eth`).
- Live status changes every minute, so prefer an offchain resolver (CCIP-Read) with signed gateway responses:
  zero gas per update, always current. Sign each response with an expiry and bind it to the queried name, so a
  response cannot be replayed for another name or after it goes stale.
- Parent name carries ENSIP-26 records: `agent-context` (what StockGuard is) and `agent-endpoint[mcp]` / `[web]`.
- Sepolia first; mainnet name only if time allows.
