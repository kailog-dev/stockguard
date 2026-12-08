/**
 * Is this token a Clanker launch? Checked onchain on Base mainnet, no API key (Stan's suggestion, Dec 8):
 * ask each official Clanker factory whether it deployed the token. v5 answers isLaunchToken(token) → bool;
 * v4 and v3.1 keep deploymentInfoForToken(token), whose first word is the token address only for their own
 * launches. (v5 has no deploymentInfoForToken: calling it reverts, verified against $KELD on Dec 8.)
 * A vanity suffix is not proof (v4 used ...b07, v5 uses ...cccc, anyone can grind either), the factory is.
 *
 * Factories from clanker-devco/DOCS references/deployed-contracts.md (Base 8453).
 */
const RPC = process.env.BASE_MAINNET_RPC_URL?.trim() || 'https://mainnet.base.org';
type Probe = 'isLaunchToken' | 'deploymentInfo';
const FACTORIES: { version: string; address: string; probe: Probe }[] = [
  { version: 'v5', address: '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0', probe: 'isLaunchToken' },
  { version: 'v4', address: '0xE85A59c628F7d27878ACeB4bf3b35733630083a9', probe: 'deploymentInfo' },
  { version: 'v3.1', address: '0x2A787b2362021cC3eEa3C24C4748a6cD5B687382', probe: 'deploymentInfo' },
];
const SELECTOR: Record<Probe, string> = {
  isLaunchToken: '0xa5e7afc0', // isLaunchToken(address) returns (bool)
  deploymentInfo: '0x06562980', // deploymentInfoForToken(address) returns (address token, …)
};

// a token's deployer never changes, so answers are kept for the life of the process
const known = new Map<string, string | null>();

async function ask(factory: string, probe: Probe, token: string): Promise<boolean> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: factory, data: SELECTOR[probe] + token.slice(2).toLowerCase().padStart(64, '0') }, 'latest'] }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`rpc ${res.status}`);
  const j = (await res.json()) as { result?: string; error?: unknown };
  if (j.error || !j.result || j.result.length < 66) return false; // revert or empty = not from this factory
  if (probe === 'isLaunchToken') return BigInt(j.result.slice(0, 66)) === 1n;
  return ('0x' + j.result.slice(26, 66)).toLowerCase() === token.toLowerCase();
}

/** "Clanker v5" / "Clanker v4" / … when an official factory deployed it, null when none did or the RPC failed. */
export async function clankerLaunchpad(token: string): Promise<string | null> {
  const key = token.toLowerCase();
  if (known.has(key)) return known.get(key)!;
  const results = await Promise.allSettled(FACTORIES.map((f) => ask(f.address, f.probe, key)));
  const hit = results.findIndex((r) => r.status === 'fulfilled' && r.value);
  const anyFailed = results.some((r) => r.status === 'rejected');
  const label = hit >= 0 ? `Clanker ${FACTORIES[hit].version}` : null;
  if (hit >= 0 || !anyFailed) {
    if (known.size > 10_000) known.clear();
    known.set(key, label); // don't remember a "no" that came from a failed RPC
  }
  return label;
}
