// Read-only: list every depeg alert and circuit-breaker event StockGuardRegistry emitted on Base Sepolia.
//   node scripts/onchain-incidents.mjs            (last 14 days)
//   node scripts/onchain-incidents.mjs 30         (last 30 days)
import { createPublicClient, http, parseAbiItem } from 'viem';
import { baseSepolia } from 'viem/chains';

const RPCS = [process.env.BASE_SEPOLIA_RPC_URL, 'https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'].filter(Boolean);
const REGISTRY = '0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4';
const days = Number(process.argv[2] || 14);

const EVENTS = [
  parseAbiItem('event DepegAlertEmitted(address indexed asset, uint256 navPriceE8, uint256 dexPriceE8, uint256 depegBps, uint256 timestamp)'),
  parseAbiItem('event CircuitBreakerTriggered(address indexed asset, uint256 depegBps, address indexed triggeredBy, uint256 timestamp)'),
  parseAbiItem('event CircuitBreakerCleared(address indexed asset, uint256 timestamp)'),
];
const NAMES = { '0xb2000000000000000000004884b426556b92883d': 'MSTRc', '0xb200000000000000000000c2e324d24d7eecd1fb': 'AAPLc', '0xb2000000000000000000004aff16039ba04bdfbc': 'INTCc' };

// Public RPCs cap eth_getLogs ranges differently; shrink the window when one says so.
async function scan(rpc) {
  const c = createPublicClient({ chain: baseSepolia, transport: http(rpc, { retryCount: 1 }) });
  const head = await c.getBlockNumber();
  // Measure the real block rate instead of assuming one (Base Sepolia runs ~0.2 s blocks, not 2 s).
  const SAMPLE = 200000n;
  const [hb, sb] = await Promise.all([c.getBlock({ blockNumber: head }), c.getBlock({ blockNumber: head - SAMPLE })]);
  const perSec = Number(SAMPLE) / Number(hb.timestamp - sb.timestamp);
  const span = BigInt(Math.ceil(days * 86400 * perSec));
  const from = head > span ? head - span : 0n;
  console.error(`block rate ${perSec.toFixed(2)}/s → scanning ${span} blocks`);
  let step = 50000n;
  const out = [];
  for (let a = from; a <= head; ) {
    const b = a + step - 1n > head ? head : a + step - 1n;
    try {
      out.push(...(await c.getLogs({ address: REGISTRY, events: EVENTS, fromBlock: a, toBlock: b })));
      a = b + 1n;
    } catch (e) {
      const m = /limited to a?\s*(\d+)|range.*?(\d{3,})/i.exec(String(e.details || e.message));
      const cap = m ? BigInt(m[1] || m[2]) : step / 4n;
      if (cap < 1000n) throw new Error(`${rpc} only allows ${cap}-block ranges`);
      step = cap < step ? cap : step / 4n;
    }
  }
  return { logs: out, from, head, rpc };
}

let res, lastErr;
for (const rpc of RPCS) {
  try { res = await scan(rpc); break; } catch (e) { lastErr = e; console.error(`skip ${rpc}: ${e.shortMessage || e.message}`); }
}
if (!res) throw lastErr;
const { logs, from, head } = res;
console.error(`using ${res.rpc}`);
logs.sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : Number(x.blockNumber - y.blockNumber)));

const fmt = (ts) => new Date(Number(ts) * 1000).toLocaleString('en-CA', { hour12: false, timeZone: process.env.TZ || 'America/Vancouver' });
const count = {};
for (const l of logs) {
  count[l.eventName] = (count[l.eventName] || 0) + 1;
  const asset = NAMES[l.args.asset.toLowerCase()] || l.args.asset;
  const bps = l.args.depegBps !== undefined ? `${(Number(l.args.depegBps) / 100).toFixed(2)}%` : '';
  console.log(`${fmt(l.args.timestamp)}  ${l.eventName.padEnd(23)} ${asset.padEnd(7)} ${bps.padStart(7)}  https://sepolia.basescan.org/tx/${l.transactionHash}`);
}
console.log(`\nlast ${days} days, blocks ${from}-${head}:`, count);
