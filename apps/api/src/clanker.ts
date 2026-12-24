/**
 * Is this token a Clanker launch, and what is it paired with? Read onchain on Base mainnet, no API key: ask each
 * official Clanker factory whether it deployed the token. v5 answers isLaunchToken(token) → bool; v4 and v3.1 keep
 * deploymentInfoForToken(token), whose first word is the token address only for their own launches. (v5 has no
 * deploymentInfoForToken: calling it reverts, verified against $KELD on Dec 8.)
 * A vanity suffix is not proof (v4 used ...b07, v5 uses ...cccc, anyone can grind either), the factory is.
 *
 * The pair asset is read from the launch itself, so it is known from the first block: no trade, volume or
 * liquidity is needed (market-data indexers only list a pool after it trades; Stan's report, Dec 23).
 *   v5: factory.creatorRights(token).poolId → hook.poolConfig(poolId).quoteToken
 *   v4: deploymentInfoForToken(token).locker → locker.tokenRewards(token).poolKey (the other currency)
 *   v3.1: identified, but its pair is not read here
 *
 * Addresses from clanker-devco/DOCS references/deployed-contracts.md (Base 8453).
 */
const RPC = process.env.BASE_MAINNET_RPC_URL?.trim() || 'https://mainnet.base.org';
type Probe = 'isLaunchToken' | 'deploymentInfo';
const FACTORIES: { version: string; address: string; probe: Probe }[] = [
  { version: 'v5', address: '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0', probe: 'isLaunchToken' },
  { version: 'v4', address: '0xE85A59c628F7d27878ACeB4bf3b35733630083a9', probe: 'deploymentInfo' },
  { version: 'v3.1', address: '0x2A787b2362021cC3eEa3C24C4748a6cD5B687382', probe: 'deploymentInfo' },
];
const V5_FACTORY = FACTORIES[0].address;
const V4_FACTORY = FACTORIES[1].address;
const V5_HOOK = '0x5E320eA6278107968C119942E57d876c5F922AcC';
const SELECTOR = {
  isLaunchToken: '0xa5e7afc0', // isLaunchToken(address) returns (bool)
  deploymentInfo: '0x06562980', // deploymentInfoForToken(address) returns (address token, address hook, address locker)
  creatorRights: '0x39b372a1', // creatorRights(address) returns (…4 addresses, bytes32 poolId, bool)
  poolConfig: '0x0885f732', // poolConfig(bytes32) returns (bool initialized, bool tokenIsCurrency0, address token, address quoteToken, …)
  tokenRewards: '0x30bd3eeb', // tokenRewards(address) returns ((address token, PoolKey poolKey, …))
  symbol: '0x95d89b41',
  name: '0x06fdde03',
} as const;

export interface ClankerLaunch {
  launchpad: string; // 'Clanker v5'
  /** The asset the launch pool is quoted in; null when it could not be read (v3.1, or an unexpected answer). */
  pairedToken: string | null;
  symbol: string | null;
  name: string | null;
}
/** `complete` is false when an RPC call failed: a "no" or a missing pair is then not a fact and must not be cached. */
export interface LaunchLookup {
  launch: ClankerLaunch | null;
  complete: boolean;
}

// a token's deployer and launch pair never change, so complete answers are kept for the life of the process
const known = new Map<string, LaunchLookup>();

const pad = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const word = (data: string, i: number) => data.slice(2 + 64 * i, 66 + 64 * i);
const addrAt = (data: string, i: number) => '0x' + word(data, i).slice(24);

/** eth_call; null when the contract reverted or returned nothing, throws when the RPC itself failed. */
async function call(to: string, data: string): Promise<string | null> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`rpc ${res.status}`);
  const j = (await res.json()) as { result?: string; error?: { code?: number; message?: string } };
  if (j.error) {
    if (j.error.code === 3 || /revert/i.test(j.error.message ?? '')) return null;
    throw new Error(`rpc error ${j.error.code ?? ''}`); // rate limit, timeout…: not an answer
  }
  return j.result && j.result.length >= 66 ? j.result : null;
}

async function ask(factory: string, probe: Probe, token: string): Promise<boolean> {
  const r = await call(factory, SELECTOR[probe] + pad(token));
  if (!r) return false; // revert or empty = not from this factory
  return probe === 'isLaunchToken' ? BigInt('0x' + word(r, 0)) === 1n : addrAt(r, 0) === token;
}

async function pairedTokenOf(version: string, token: string): Promise<string | null> {
  if (version === 'v5') {
    const rights = await call(V5_FACTORY, SELECTOR.creatorRights + pad(token));
    if (!rights || rights.length < 2 + 64 * 5) return null;
    const cfg = await call(V5_HOOK, SELECTOR.poolConfig + word(rights, 4));
    if (!cfg || cfg.length < 2 + 64 * 4 || addrAt(cfg, 2) !== token) return null;
    return addrAt(cfg, 3);
  }
  if (version === 'v4') {
    const info = await call(V4_FACTORY, SELECTOR.deploymentInfo + pad(token));
    if (!info || info.length < 2 + 64 * 3) return null;
    const rewards = await call(addrAt(info, 2), SELECTOR.tokenRewards + pad(token));
    if (!rewards || rewards.length < 2 + 64 * 7 || addrAt(rewards, 1) !== token) return null; // word 0 = tuple offset
    const [c0, c1] = [addrAt(rewards, 2), addrAt(rewards, 3)];
    return c0 === token ? c1 : c1 === token ? c0 : null;
  }
  return null;
}

/** ERC-20 symbol()/name(). Chosen by whoever launched the token: control and direction characters are dropped, length capped. */
async function text(token: string, selector: string, max: number): Promise<string | null> {
  const r = await call(token, selector).catch(() => null);
  if (!r || r.length < 2 + 64 * 2) return null;
  const len = Number(BigInt('0x' + word(r, 1)));
  if (!Number.isSafeInteger(len) || len === 0 || len > 1_000) return null;
  const s = Buffer.from(r.slice(2 + 128, 2 + 128 + len * 2), 'hex').toString('utf8').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, '').trim();
  return s ? [...s].slice(0, max).join('') : null;
}

/** The official Clanker launch behind this address, if any, with its onchain pair asset. Never throws. */
export async function clankerLaunch(address: string): Promise<LaunchLookup> {
  const token = address.toLowerCase();
  const hitCache = known.get(token);
  if (hitCache) return hitCache;
  const results = await Promise.allSettled(FACTORIES.map((f) => ask(f.address, f.probe, token)));
  const hit = results.findIndex((r) => r.status === 'fulfilled' && r.value);
  let out: LaunchLookup;
  if (hit < 0) {
    out = { launch: null, complete: results.every((r) => r.status === 'fulfilled') };
  } else {
    const { version } = FACTORIES[hit];
    const [pair, symbol, name] = await Promise.all([
      pairedTokenOf(version, token).then((v) => ({ v, ok: true }), () => ({ v: null, ok: false })),
      text(token, SELECTOR.symbol, 24),
      text(token, SELECTOR.name, 60),
    ]);
    out = { launch: { launchpad: `Clanker ${version}`, pairedToken: pair.v, symbol, name }, complete: pair.ok && symbol !== null };
  }
  if (out.complete) {
    if (known.size > 10_000) known.clear();
    known.set(token, out);
  }
  return out;
}
