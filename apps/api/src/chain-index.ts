/**
 * On-chain index of StockGuardRegistry events, read straight from Base Sepolia (not from the worker's local log).
 *
 * Why: the worker's onchain.json keeps only the last 500 transactions, so a public board built on it forgets the
 * real alerts within days. The chain never forgets. This walks eth_getLogs in chunks (public RPCs cap the range),
 * keeps a small cache in .data/chain-index.json and then only reads new blocks.
 *
 * Classification (all from public data):
 *   - drill alert:  a DepegAlertEmitted whose tx hash is in the drill logs (.data/drills.jsonl, vault-drills.jsonl,
 *                   latency drills, or a DRILL entry in onchain.json). Drills are synthetic prices, labelled on-chain.
 *   - real alert:   every other DepegAlertEmitted.
 *   - real trip:    CircuitBreakerTriggered with depegBps > 0 within 15 min after a real alert on the same asset.
 *   - drill trip:   the same, after a drill alert.
 *   - watchdog trip: CircuitBreakerTriggered with depegBps == 0 (Reactive tripped it because reports stopped).
 *   - unmatched trip: depegBps > 0 with no alert in the window (e.g. a manual owner trip); never counted as real.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const TOPIC = {
  REPORTED: '0x1fb82bedfca2234dd287934ccd500c483f889d5167e4ac4ff4bc54fa784dd05a',
  ALERT: '0x85e644002524ce49468d837e9b2583a9c43b0ff98b6fa3dc44a9ce573482e98f',
  TRIPPED: '0x6998eb9d5074c5e2426d24317f9b5be416042c2e2c878d03c22e67df841cea3f',
  CLEARED: '0xc98411b658d28a813b0d4731dcd443f8685485f11cd677ce92f2ac5723d4d712',
} as const;

const STEP = 45_000; // blocks per eth_getLogs call; sepolia.base.org accepts this range
const LOOKBACK_BLOCKS = 45_000 * 40; // ~41 days of Base blocks (2 s) for the first scan, older than the registry
const REFRESH_MS = 5 * 60_000;
const TRIP_WINDOW_SEC = 15 * 60;

export interface ChainEvent {
  kind: 'ALERT' | 'TRIPPED' | 'CLEARED';
  asset: string; // lower-case
  depegBps: number | null;
  timestamp: number; // seconds, from the event itself
  block: number;
  txHash: string;
}

interface Cache {
  registry: string;
  lastBlock: number;
  firstBlock: number;
  reports: number; // MarketReported count
  firstReportBlock: number | null;
  events: ChainEvent[];
}

export interface ChainStats {
  network: string;
  chainId: number;
  registry: string;
  indexedFromBlock: number;
  indexedToBlock: number;
  updatedAt: number;
  priceReports: number;
  realAlerts: number;
  realTrips: number;
  watchdogTrips: number;
  drillAlerts: number;
  drillTrips: number;
  clears: number;
  breakerEvents: Array<ChainEvent & { label: 'real' | 'drill' | 'watchdog' | 'clear' | 'unmatched' }>;
}

const hexNum = (h: string) => Number(BigInt(h));
const word = (data: string, i: number) => '0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64);

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

/** Every tx hash that appears in the local drill logs. Drills are the only synthetic prices we ever report. */
function drillTxHashes(dataDir: string): Set<string> {
  const out = new Set<string>();
  let files: string[] = [];
  try {
    files = readdirSync(dataDir).filter((f) => /drill/i.test(f));
  } catch {
    /* no data dir */
  }
  for (const f of files) {
    try {
      for (const m of readFileSync(path.join(dataDir, f), 'utf8').matchAll(/0x[0-9a-fA-F]{64}/g)) out.add(m[0].toLowerCase());
    } catch {
      /* unreadable */
    }
  }
  try {
    const log = JSON.parse(readFileSync(path.join(dataDir, 'onchain.json'), 'utf8')) as Array<{ kind: string; txHash: string }>;
    for (const e of log) if (e.kind === 'DRILL' && e.txHash) out.add(e.txHash.toLowerCase());
  } catch {
    /* no log */
  }
  return out;
}

export function createChainIndex(opts: { rpcUrl: string; registry: string | null; dataDir: string; chainId: number; network: string; fromBlock?: number }) {
  const file = path.join(opts.dataDir, 'chain-index.json');
  let cache: Cache | null = null;
  let stats: ChainStats | null = null;
  let running = false;
  let lastError: string | null = null;
  let progress: { from: number; at: number; head: number } | null = null;

  function load(): Cache | null {
    if (!opts.registry) return null;
    try {
      const c = JSON.parse(readFileSync(file, 'utf8')) as Cache;
      if (c.registry.toLowerCase() === opts.registry.toLowerCase()) return c;
    } catch {
      /* first run */
    }
    return null;
  }

  function save(c: Cache) {
    try {
      mkdirSync(opts.dataDir, { recursive: true });
      // write then rename, so a crash never leaves a half-written cache
      writeFileSync(file + '.tmp', JSON.stringify(c));
      renameSync(file + '.tmp', file);
    } catch (err) {
      console.error('[chain-index] save failed:', err instanceof Error ? err.message : err);
    }
  }

  function compute(c: Cache): ChainStats {
    const drills = drillTxHashes(opts.dataDir);
    const events = [...c.events].sort((a, b) => a.block - b.block);
    const alerts = events.filter((e) => e.kind === 'ALERT');
    const isDrillAlert = (e: ChainEvent) => drills.has(e.txHash);
    const labelled = events.map((e) => {
      if (e.kind === 'CLEARED') return { ...e, label: 'clear' as const };
      if (e.kind === 'ALERT') return { ...e, label: isDrillAlert(e) ? ('drill' as const) : ('real' as const) };
      if (!e.depegBps) return { ...e, label: 'watchdog' as const };
      const cause = alerts
        .filter((a) => a.asset === e.asset && a.block <= e.block && e.timestamp - a.timestamp <= TRIP_WINDOW_SEC)
        .pop();
      if (!cause) return { ...e, label: 'unmatched' as const }; // e.g. an owner trip; never counted as real
      return { ...e, label: isDrillAlert(cause) ? ('drill' as const) : ('real' as const) };
    });
    const count = (kind: ChainEvent['kind'], label: string) => labelled.filter((e) => e.kind === kind && e.label === label).length;
    return {
      network: opts.network,
      chainId: opts.chainId,
      registry: c.registry,
      indexedFromBlock: c.firstBlock,
      indexedToBlock: c.lastBlock,
      updatedAt: Date.now(),
      priceReports: c.reports,
      realAlerts: count('ALERT', 'real'),
      drillAlerts: count('ALERT', 'drill'),
      realTrips: count('TRIPPED', 'real'),
      drillTrips: count('TRIPPED', 'drill'),
      watchdogTrips: count('TRIPPED', 'watchdog'),
      clears: labelled.filter((e) => e.kind === 'CLEARED').length,
      breakerEvents: labelled.filter((e) => e.label !== 'drill').slice(-20).reverse(),
    };
  }

  async function refresh() {
    if (running || !opts.registry) return;
    running = true;
    try {
      const head = hexNum(await rpc<string>(opts.rpcUrl, 'eth_blockNumber', []));
      const c: Cache = cache ?? load() ?? {
        registry: opts.registry,
        lastBlock: (opts.fromBlock ?? Math.max(0, head - LOOKBACK_BLOCKS)) - 1,
        firstBlock: opts.fromBlock ?? Math.max(0, head - LOOKBACK_BLOCKS),
        reports: 0,
        firstReportBlock: null,
        events: [],
      };
      cache = c; // keep progress even if a later chunk fails; the next run resumes from c.lastBlock
      let step = STEP;
      for (let from = c.lastBlock + 1; from <= head; ) {
        const to = Math.min(from + step - 1, head);
        let logs: Array<{ topics: string[]; data: string; blockNumber: string; transactionHash: string }>;
        try {
          logs = await rpc<typeof logs>(opts.rpcUrl, 'eth_getLogs', [
            { address: opts.registry, topics: [[TOPIC.REPORTED, TOPIC.ALERT, TOPIC.TRIPPED, TOPIC.CLEARED]], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) },
          ]);
        } catch (err) {
          // RPCs cap the block range or the result size: halve the range and retry, down to 200 blocks
          if (step > 200) {
            step = Math.max(200, Math.floor(step / 2));
            continue;
          }
          throw err;
        }
        progress = { from: c.firstBlock, at: to, head };
        for (const l of logs) {
          const t0 = l.topics[0].toLowerCase();
          const block = hexNum(l.blockNumber);
          const asset = ('0x' + l.topics[1].slice(26)).toLowerCase();
          const txHash = l.transactionHash.toLowerCase();
          if (t0 === TOPIC.REPORTED) {
            c.reports++;
            c.firstReportBlock ??= block;
          } else if (t0 === TOPIC.ALERT) {
            c.events.push({ kind: 'ALERT', asset, depegBps: hexNum(word(l.data, 2)), timestamp: hexNum(word(l.data, 3)), block, txHash });
          } else if (t0 === TOPIC.TRIPPED) {
            c.events.push({ kind: 'TRIPPED', asset, depegBps: hexNum(word(l.data, 0)), timestamp: hexNum(word(l.data, 1)), block, txHash });
          } else if (t0 === TOPIC.CLEARED) {
            c.events.push({ kind: 'CLEARED', asset, depegBps: null, timestamp: hexNum(word(l.data, 0)), block, txHash });
          }
        }
        c.lastBlock = to; // advance only after a chunk fully succeeded
        from = to + 1;
        if (step < STEP) step = Math.min(STEP, step * 2);
        if ((to - c.firstBlock) % (STEP * 5) < step) save(c);
      }
      cache = c;
      save(c);
      stats = compute(c);
      lastError = null;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.error('[chain-index]', lastError);
      // keep serving the last complete result; never publish a half-scanned count
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (!opts.registry) return;
      void refresh();
      setInterval(() => void refresh(), REFRESH_MS).unref();
    },
    /** while the first scan runs: how far it got, and the last error if any */
    status() {
      return { lastError, progress };
    },
    /** null until the first scan finishes */
    stats(): (ChainStats & { lastError: string | null }) | null {
      return stats ? { ...stats, lastError } : null;
    },
  };
}
