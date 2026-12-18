/**
 * On-chain index of StockGuardRegistry events, read straight from Base Sepolia (not from the worker's local log).
 *
 * Why: the worker's onchain.json keeps only the last 500 transactions, so a public board built on it forgets the
 * real alerts within days. The chain never forgets. This walks eth_getLogs in chunks (public RPCs cap the range),
 * keeps a cache in .data/chain-index.json and afterwards only reads new blocks.
 *
 * Start block: STOCKGUARD_REGISTRY_FROM_BLOCK, or the first block at/after STOCKGUARD_REGISTRY_SINCE (an ISO date,
 * default 2026-11-15), found by binary search on block timestamps. Base Sepolia makes ~5 blocks/s, so block counts
 * are never used as a proxy for time.
 *
 * Counting is by incident, not by event. While a gap persists the reporter re-confirms it on-chain and every
 * confirmation emits DepegAlertEmitted again; counting those as separate alerts would inflate the numbers.
 *   incident:  per asset, from the first alert (or trip) while the breaker is clear, to the next CircuitBreakerCleared.
 *   drill:     any of its transactions appears in the local drill logs (synthetic prices, labelled DRILL).
 *   watchdog:  opened by a trip with depegBps == 0 (Reactive tripped it because reports stopped).
 *   real:      everything else that has at least one DepegAlertEmitted.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const TOPIC = {
  REPORTED: '0x1fb82bedfca2234dd287934ccd500c483f889d5167e4ac4ff4bc54fa784dd05a',
  ALERT: '0x85e644002524ce49468d837e9b2583a9c43b0ff98b6fa3dc44a9ce573482e98f',
  TRIPPED: '0x6998eb9d5074c5e2426d24317f9b5be416042c2e2c878d03c22e67df841cea3f',
  CLEARED: '0xc98411b658d28a813b0d4731dcd443f8685485f11cd677ce92f2ac5723d4d712',
} as const;

const MAX_STEP = 45_000; // blocks per eth_getLogs call that sepolia.base.org accepted in our tests
const MIN_STEP = 200;
const PARALLEL = 4; // chunks fetched at once while catching up
const REFRESH_MS = 5 * 60_000;
const CATCHUP_PAUSE_MS = 1_000;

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
  firstBlock: number; // oldest block scanned
  lastBlock: number; // newest block scanned
  reports: number; // MarketReported count
  events: ChainEvent[];
}

export interface Incident {
  asset: string;
  type: 'real' | 'watchdog' | 'drill' | 'unmatched';
  start: number; // seconds
  end: number | null; // null while the breaker is still tripped
  peakBps: number | null;
  alerts: number; // on-chain confirmations (DepegAlertEmitted)
  trips: number;
  startTx: string;
  clearTx: string | null;
}

export interface ChainStats {
  network: string;
  chainId: number;
  registry: string;
  indexedFromBlock: number;
  indexedToBlock: number;
  updatedAt: number;
  priceReports: number;
  realIncidents: number;
  realConfirmations: number;
  realTrips: number;
  openIncidents: number;
  watchdogIncidents: number;
  drillIncidents: number;
  clears: number;
  firstEventAt: number | null;
  incidents: Incident[]; // newest first, drills left out
}

const hexNum = (h: string) => Number(BigInt(h));
const word = (data: string, i: number) => '0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'stockguard-chain-index/1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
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

export function buildIncidents(events: ChainEvent[], drills: Set<string>): Incident[] {
  const sorted = [...events].sort((a, b) => a.block - b.block || a.timestamp - b.timestamp);
  const open = new Map<string, Incident & { txs: string[] }>();
  const done: Array<Incident & { txs: string[] }> = [];
  for (const e of sorted) {
    let inc = open.get(e.asset);
    if (e.kind === 'CLEARED') {
      if (inc) {
        inc.end = e.timestamp;
        inc.clearTx = e.txHash;
        inc.txs.push(e.txHash);
        done.push(inc);
        open.delete(e.asset);
      }
      continue;
    }
    if (!inc) {
      const type: Incident['type'] = e.kind === 'ALERT' ? 'real' : e.depegBps ? 'unmatched' : 'watchdog';
      inc = { asset: e.asset, type, start: e.timestamp, end: null, peakBps: null, alerts: 0, trips: 0, startTx: e.txHash, clearTx: null, txs: [] };
      open.set(e.asset, inc);
    }
    inc.txs.push(e.txHash);
    if (e.kind === 'ALERT') {
      inc.alerts++;
      if (inc.type === 'unmatched') inc.type = 'real';
    } else inc.trips++;
    if (e.depegBps) inc.peakBps = Math.max(inc.peakBps ?? 0, e.depegBps);
  }
  const all = [...done, ...open.values()];
  for (const inc of all) if (inc.txs.some((h) => drills.has(h))) inc.type = 'drill';
  return all.sort((a, b) => a.start - b.start).map(({ txs: _txs, ...rest }) => rest);
}

export function createChainIndex(opts: { rpcUrl: string; registry: string | null; dataDir: string; chainId: number; network: string; fromBlock?: number; since?: string }) {
  const file = path.join(opts.dataDir, 'chain-index.json');
  let cache: Cache | null = null;
  let stats: ChainStats | null = null;
  let running = false;
  let lastError: string | null = null;
  let progress: { from: number; at: number; head: number } | null = null;
  let stepCeiling = MAX_STEP;
  let desiredStart: number | null = null;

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
      writeFileSync(file + '.tmp', JSON.stringify(c)); // write then rename: a crash never leaves half a cache
      renameSync(file + '.tmp', file);
    } catch (err) {
      console.error('[chain-index] save failed:', err instanceof Error ? err.message : err);
    }
  }

  /** First block whose timestamp is >= ts, by binary search (about 25 calls). */
  async function blockAt(ts: number, head: number): Promise<number> {
    let lo = 0;
    let hi = head;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      let b: { timestamp: string } | null = null;
      try {
        b = await rpc<{ timestamp: string }>(opts.rpcUrl, 'eth_getBlockByNumber', ['0x' + mid.toString(16), false]);
      } catch (err) {
        // public nodes prune old history ("earliest available N"); anything that old is before our start date anyway
        const m = /earliest available (\d+)/i.exec(err instanceof Error ? err.message : '');
        if (!m) throw err;
        lo = Math.max(mid + 1, Number(m[1]));
        continue;
      }
      if (!b || hexNum(b.timestamp) < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  async function startBlock(head: number): Promise<number> {
    if (opts.fromBlock) return opts.fromBlock;
    const since = Date.parse(opts.since || '2026-11-15T00:00:00Z');
    return blockAt(Math.floor(since / 1000), head);
  }

  function ingest(c: Cache, logs: Array<{ topics: string[]; data: string; blockNumber: string; transactionHash: string }>) {
    for (const l of logs) {
      const t0 = l.topics[0].toLowerCase();
      const block = hexNum(l.blockNumber);
      const asset = ('0x' + l.topics[1].slice(26)).toLowerCase();
      const txHash = l.transactionHash.toLowerCase();
      if (t0 === TOPIC.REPORTED) c.reports++;
      else if (t0 === TOPIC.ALERT) c.events.push({ kind: 'ALERT', asset, depegBps: hexNum(word(l.data, 2)), timestamp: hexNum(word(l.data, 3)), block, txHash });
      else if (t0 === TOPIC.TRIPPED) c.events.push({ kind: 'TRIPPED', asset, depegBps: hexNum(word(l.data, 0)), timestamp: hexNum(word(l.data, 1)), block, txHash });
      else if (t0 === TOPIC.CLEARED) c.events.push({ kind: 'CLEARED', asset, depegBps: null, timestamp: hexNum(word(l.data, 0)), block, txHash });
    }
  }

  async function getLogs(from: number, to: number) {
    return rpc<Array<{ topics: string[]; data: string; blockNumber: string; transactionHash: string }>>(opts.rpcUrl, 'eth_getLogs', [
      { address: opts.registry, topics: [[TOPIC.REPORTED, TOPIC.ALERT, TOPIC.TRIPPED, TOPIC.CLEARED]], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) },
    ]);
  }

  /** Scans [from, to] in order, PARALLEL chunks at a time. Calls onBatch after each contiguous batch succeeds. */
  async function scan(c: Cache, from: number, to: number, onBatch: (upTo: number) => void) {
    let at = from;
    let failures = 0;
    while (at <= to) {
      const step = Math.max(MIN_STEP, stepCeiling);
      const ranges: Array<[number, number]> = [];
      for (let i = 0, s = at; i < PARALLEL && s <= to; i++, s += step) ranges.push([s, Math.min(s + step - 1, to)]);
      try {
        const results = await Promise.all(ranges.map(([a, b]) => getLogs(a, b)));
        for (const r of results) ingest(c, r);
        at = ranges[ranges.length - 1][1] + 1;
        failures = 0;
        onBatch(at - 1);
      } catch (err) {
        failures++;
        const msg = err instanceof Error ? err.message : String(err);
        // a range/size limit: shrink and remember; anything else (rate limit, timeout): back off and retry
        if (/range|limit|too many|exceed|large|413|payload|response size/i.test(msg) && stepCeiling > MIN_STEP) stepCeiling = Math.max(MIN_STEP, Math.floor(stepCeiling / 2));
        if (failures > 8) throw err;
        await sleep(Math.min(30_000, 1_000 * 2 ** failures));
      }
    }
  }

  function compute(c: Cache): ChainStats {
    const incidents = buildIncidents(c.events, drillTxHashes(opts.dataDir));
    const real = incidents.filter((i) => i.type === 'real');
    return {
      network: opts.network,
      chainId: opts.chainId,
      registry: c.registry,
      indexedFromBlock: c.firstBlock,
      indexedToBlock: c.lastBlock,
      updatedAt: Date.now(),
      priceReports: c.reports,
      realIncidents: real.length,
      realConfirmations: real.reduce((a, i) => a + i.alerts, 0),
      realTrips: real.reduce((a, i) => a + i.trips, 0),
      openIncidents: real.filter((i) => i.end == null).length,
      watchdogIncidents: incidents.filter((i) => i.type === 'watchdog').length,
      drillIncidents: incidents.filter((i) => i.type === 'drill').length,
      clears: c.events.filter((e) => e.kind === 'CLEARED').length,
      firstEventAt: c.events.length ? Math.min(...c.events.map((e) => e.timestamp)) : null,
      incidents: incidents.filter((i) => i.type !== 'drill').reverse().slice(0, 25),
    };
  }

  async function refresh(): Promise<boolean> {
    if (running || !opts.registry) return true;
    running = true;
    let caughtUp = false;
    try {
      const head = hexNum(await rpc<string>(opts.rpcUrl, 'eth_blockNumber', []));
      let c = cache ?? load();
      desiredStart ??= await startBlock(head); // once per process: ~25 header reads
      const start = desiredStart;
      if (!c) c = { registry: opts.registry, firstBlock: start, lastBlock: start - 1, reports: 0, events: [] };
      cache = c;

      // 1) backfill older blocks if the start moved earlier than what the cache covers
      if (start < c.firstBlock) {
        const older: Cache = { ...c, reports: 0, events: [] };
        const end = c.firstBlock - 1;
        await scan(older, start, end, (upTo) => (progress = { from: start, at: upTo, head }));
        c.reports += older.reports;
        c.events = [...older.events, ...c.events];
        c.firstBlock = start;
        save(c);
      }

      // 2) forward to the head
      let sinceSave = 0;
      await scan(c, c.lastBlock + 1, head, (upTo) => {
        c!.lastBlock = upTo;
        progress = { from: c!.firstBlock, at: upTo, head };
        if (++sinceSave >= 10) {
          save(c!);
          sinceSave = 0;
        }
      });
      save(c);
      stats = compute(c);
      progress = null;
      lastError = null;
      caughtUp = true;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.error('[chain-index]', lastError);
      if (cache) save(cache);
      // keep serving the last complete result; never publish a half-scanned count
    } finally {
      running = false;
    }
    return caughtUp;
  }

  return {
    start() {
      if (!opts.registry) return;
      // Serve the last saved scan right away. The file is always a complete, contiguous range
      // [firstBlock..lastBlock] (written only after whole batches), so its counts are exact as of lastBlock,
      // just behind the head until the first refresh catches up. Without this, every restart showed
      // "indexing" (empty tiles on /usage and /pricing, incident cards 302) for several minutes.
      const saved = load();
      if (saved && saved.events.length) {
        cache = saved;
        stats = compute(saved);
      }
      const loop = async () => {
        const ok = await refresh();
        setTimeout(() => void loop(), ok ? REFRESH_MS : CATCHUP_PAUSE_MS * 30).unref();
      };
      void loop();
    },
    status() {
      return { lastError, progress };
    },
    /** One incident (drills included, so a drill link says DRILL instead of 404), looked up by any of its tx hashes. */
    incident(tx: string): Incident | null {
      if (!cache || !stats) return null;
      const h = tx.toLowerCase();
      const all = buildIncidents(cache.events, drillTxHashes(opts.dataDir));
      return all.find((i) => i.startTx === h || i.clearTx === h) ?? null;
    },
    /**
     * Live breaker state for one asset: isHealthy(asset) read from the registry now, plus its latest
     * non-drill incident from the index. healthy is null when the registry or the RPC can't be read.
     */
    async health(asset: string): Promise<{ healthy: boolean | null; registered: boolean | null; breakerActive: boolean | null; last: Incident | null }> {
      const a = asset.toLowerCase();
      let healthy: boolean | null = null;
      if (opts.registry) {
        try {
          const r = await rpc<string>(opts.rpcUrl, 'eth_call', [{ to: opts.registry, data: '0xd4d9bc68' + a.slice(2).padStart(64, '0') }, 'latest']);
          healthy = BigInt(r) !== 0n;
        } catch {
          healthy = null;
        }
      }
      // getAsset(asset): tuple with a string → word0 is the offset; registered = word1, circuitBreakerActive = word3
      let registered: boolean | null = null, breakerActive: boolean | null = null;
      if (opts.registry) {
        try {
          const r = await rpc<string>(opts.rpcUrl, 'eth_call', [{ to: opts.registry, data: '0x30b8b2c6' + a.slice(2).padStart(64, '0') }, 'latest']);
          const w = (i: number) => BigInt('0x' + (r.slice(2 + i * 64, 2 + (i + 1) * 64) || '0'));
          registered = w(1) !== 0n;
          breakerActive = w(3) !== 0n;
        } catch {
          registered = null; breakerActive = null;
        }
      }
      const incs = cache ? buildIncidents(cache.events.filter((e) => e.asset === a), drillTxHashes(opts.dataDir)).filter((i) => i.type !== 'drill') : [];
      return { healthy, registered, breakerActive, last: incs.length ? incs[incs.length - 1] : null };
    },
    /** null until the first full scan finishes */
    stats(): (ChainStats & { lastError: string | null }) | null {
      return stats ? { ...stats, lastError } : null;
    },
  };
}
