/**
 * StockGuard API — read-only market-integrity data for Coinbase tokenized stocks on Base.
 * No trading, swaps, quotes-to-execute or order routing, by design.
 *
 * Free (humans, the web app):
 *   GET  /api/health
 *   GET  /api/board                    latest board written by the worker
 *   GET  /api/assets/:symbol           one row + 24h history + on-chain events
 *   GET  /api/history/:symbol?hours=24
 *   GET  /api/onchain                  Base Sepolia mirror log (reports, drills, breaker callbacks)
 *   GET  /api/sentinel                 Reactive sentinel health on Lasna: balance, debt, watchdog state, days left
 *   GET  /api/alerts                   hash-chained alert log + chain verification
 *   POST /api/scan  { address }        "is this token an official Coinbase tokenized stock?"
 *   GET  /api/agent                    machine-readable description of the paid agent endpoint
 *   GET  /api/xl                       X Layer routing verdicts (apps/api/src/xl.ts)
 *   GET  /api/usage?days=14            daily usage totals (traction, no personal data)
 *   GET  /api/c/:address              shareable token-check page (verdict in the link preview)
 *   GET  /api/check/:address          token check as JSON
 *   GET  /api/i/:tx                   shareable card for one on-chain incident
 *   GET  /api/traction                 public usage board data: totals, daily, on-chain activity (/usage page)
 * Partners identify themselves with ?client=<name> or the X-StockGuard-Client header (counted per day).
 * Paid (agents, x402):
 *   GET  /api/agent/risk?symbol=AAPLc   same data as one board row, settled per call in USDC via x402
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { HTTPFacilitatorClient } from '@x402/core/server';
import {
  BASE_SEPOLIA_ID,
  computeReportHash,
  dataDir,
  evaluateTokenizedStockRisk,
  fetchDexQuote,
  fetchTokenPairs,
  findOfficial,
  getOfficialRegistry,
  isEvmAddress,
  isUsMarketClosed,
  readAuditRecords,
  readBoard,
  readHistory,
  readOnchainLog,
  readSentinelState,
  REACTIVE_CALLBACK_PROXY,
  RiskInputError,
  verifyAuditChain,
} from '@stockguard/core';
import { registerXl } from './xl.js';
import { registerBilling } from './billing.js';
import { createChainIndex } from './chain-index.js';
import { renderCheckPage, headline, gapPct, type BreakerView, type CheckData } from './check-page.js';
import { renderIncidentPage } from './incident-page.js';
import { renderCheckCard } from './og-card.js';
import { clankerLaunch } from './clanker.js';

const PORT = Number(process.env.PORT ?? 8787);
const STALE_BOARD_SEC = 300;
const DISCLAIMER =
  'Market-integrity data only. Not trading or investment advice. Coinbase tokenized stocks are not offered to US persons.';

const app = new Hono();

// ------------------------------------------------------------------ basics: CORS, body limit, rate limit
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
app.use('*', cors({ origin: (origin) => (ALLOWED_ORIGINS.includes(origin) ? origin : null), exposeHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE', 'X-PAYMENT-RESPONSE'] }));
app.use('/api/*', bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: 'Body too large' }, 413) }));

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = Number(process.env.RATE_LIMIT_PER_MIN ?? 120);
const hits = new Map<string, { count: number; resetAt: number }>();
const clientIp = (c: Context) =>
  c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip') || 'local';

app.use('/api/*', async (c, next) => {
  const ip = clientIp(c);
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now > h.resetAt) hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
  else if (++h.count > MAX_PER_WINDOW) return c.json({ error: 'Too many requests' }, 429);
  if (hits.size > 10_000) for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
  await next();
});

// integrations: count successful GETs that carry a client name (after the handler ran)
app.use('/api/*', async (c, next) => {
  await next();
  if (c.req.method === 'GET' && c.res.status < 400) countClient(c);
});

app.onError((err, c) => {
  if (err instanceof RiskInputError) return c.json({ error: err.message }, 400);
  console.error('[api]', err);
  return c.json({ error: 'Internal error' }, 500);
});

// ------------------------------------------------------------------ usage counters (traction you can show)
// Per-UTC-day counters in .data/usage/YYYY-MM-DD.json. Every counter (not only new visitors) is persisted with a
// short debounce, and the day's file is reloaded on start, so a restart never loses or overwrites numbers.
// Visitors are counted with a salted hash of IP + user agent; raw IPs are never stored. A restart rotates the salt,
// so a returning visitor may be counted once more that day (documented, conservative to report as an upper bound).
interface DayUsage {
  day: string;
  visitors: number;
  boardRequests: number;
  scans: number;
  agentPaid: number;
  /** calls per self-identified integration (?client= / X-StockGuard-Client), e.g. { "orvyn": 412 } */
  clients: Record<string, number>;
}
const usage = { startedAt: Date.now(), today: { day: '', visitors: 0, boardRequests: 0, scans: 0, agentPaid: 0, clients: {} } as DayUsage };
const MAX_CLIENTS_PER_DAY = 100;
const seen = new Set<string>();
const SALT = crypto.randomUUID();
let saveTimer: NodeJS.Timeout | null = null;

function usageFile(day: string) {
  return path.join(dataDir(), 'usage', `${day}.json`);
}

function rollDay(): DayUsage {
  const day = new Date().toISOString().slice(0, 10);
  if (usage.today.day !== day) {
    if (usage.today.day) flushUsage(); // close out yesterday
    seen.clear();
    let loaded: Partial<DayUsage> = {};
    try {
      loaded = JSON.parse(readFileSync(usageFile(day), 'utf8')) as Partial<DayUsage>;
    } catch {
      /* first request of the day */
    }
    usage.today = {
      day,
      visitors: Number(loaded.visitors) || 0,
      boardRequests: Number(loaded.boardRequests) || 0,
      scans: Number(loaded.scans) || 0,
      agentPaid: Number(loaded.agentPaid) || 0,
      clients: loaded.clients && typeof loaded.clients === 'object' ? { ...loaded.clients } : {},
    };
  }
  return usage.today;
}

function flushUsage() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const snap = { ...usage.today, clients: { ...usage.today.clients } };
  if (!snap.day) return;
  try {
    mkdirSync(path.dirname(usageFile(snap.day)), { recursive: true });
    writeFileSync(usageFile(snap.day), JSON.stringify(snap));
  } catch (err) {
    console.error('[usage] save failed:', err instanceof Error ? err.message : err);
  }
}

function bump(field: 'boardRequests' | 'scans' | 'agentPaid', c?: Context) {
  const t = rollDay();
  t[field]++;
  if (c) {
    const id = createHash('sha256').update(`${SALT}|${t.day}|${clientIp(c)}|${c.req.header('user-agent') ?? ''}`).digest('hex');
    if (!seen.has(id)) {
      seen.add(id);
      t.visitors++;
    }
  }
  // paid calls are the most valuable number: write immediately; everything else within 5 s
  if (field === 'agentPaid') flushUsage();
  else if (!saveTimer) saveTimer = setTimeout(flushUsage, 5_000);
}

/** Counts a successful data call from a self-identified integration. Names: 2-40 chars of a-z 0-9 . _ - */
function countClient(c: Context) {
  const raw = (c.req.query('client') ?? c.req.header('x-stockguard-client') ?? '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{2,40}$/.test(raw)) return;
  const t = rollDay();
  if (!(raw in t.clients) && Object.keys(t.clients).length >= MAX_CLIENTS_PER_DAY) return;
  t.clients[raw] = (t.clients[raw] ?? 0) + 1;
  if (!saveTimer) saveTimer = setTimeout(flushUsage, 5_000);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    flushUsage();
    process.exit(0);
  });
}

// ------------------------------------------------------------------ x402 (agents pay per call)
const X402_PAY_TO = process.env.X402_PAY_TO?.trim();
const X402_NETWORK = (process.env.X402_NETWORK?.trim() || 'eip155:84532') as `${string}:${string}`;
const X402_PRICE = process.env.X402_PRICE?.trim() || '$0.001';
const X402_FACILITATOR = process.env.X402_FACILITATOR_URL?.trim() || 'https://x402.org/facilitator';
const x402Enabled = Boolean(X402_PAY_TO && isEvmAddress(X402_PAY_TO));

if (x402Enabled) {
  const facilitator = new HTTPFacilitatorClient({ url: X402_FACILITATOR });
  const server = new x402ResourceServer(facilitator).register(X402_NETWORK, new ExactEvmScheme());
  app.use(
    paymentMiddleware(
      {
        'GET /api/agent/risk': {
          accepts: [{ scheme: 'exact', price: X402_PRICE, network: X402_NETWORK, payTo: X402_PAY_TO as `0x${string}` }],
          description: 'StockGuard risk check for one Coinbase tokenized stock on Base (NAV vs DEX, grade, flags)',
          mimeType: 'application/json',
        },
      },
      server,
    ),
  );
}

// ------------------------------------------------------------------ helpers
async function boardOr503(c: Context) {
  const board = await readBoard();
  if (!board) {
    c.status(503);
    return { board: null, res: c.json({ error: 'No data yet — start the worker (npm run worker).' }) };
  }
  return { board, res: null };
}

function boardAgeSec(generatedAt: number) {
  return Math.round((Date.now() - generatedAt) / 1000);
}

// ------------------------------------------------------------------ routes
app.get('/api/health', async (c) => {
  const board = await readBoard();
  const age = board ? boardAgeSec(board.generatedAt) : null;
  return c.json({
    ok: age !== null && age < STALE_BOARD_SEC && board?.sources.registry.source !== 'unavailable',
    registry: board?.sources.registry ?? null,
    boardAgeSec: age,
    x402: x402Enabled ? { network: X402_NETWORK, price: X402_PRICE } : null,
    onchain: process.env.STOCKGUARD_REGISTRY_ADDRESS ? { chainId: BASE_SEPOLIA_ID, registry: process.env.STOCKGUARD_REGISTRY_ADDRESS } : null,
    usage: (() => {
      const { clients, ...today } = rollDay(); // partner names stay private
      return { startedAt: usage.startedAt, today: { ...today, integrations: Object.keys(clients).length } };
    })(),
  });
});

app.get('/api/board', async (c) => {
  const { board, res } = await boardOr503(c);
  if (!board) return res;
  bump('boardRequests', c);
  return c.json({ ...board, ageSec: boardAgeSec(board.generatedAt), stale: boardAgeSec(board.generatedAt) > STALE_BOARD_SEC, disclaimer: DISCLAIMER });
});

app.get('/api/assets/:symbol', async (c) => {
  const { board, res } = await boardOr503(c);
  if (!board) return res;
  const symbol = c.req.param('symbol').toUpperCase();
  const row = board.rows.find((r) => r.symbol.toUpperCase() === symbol);
  if (!row) return c.json({ error: 'Unknown symbol' }, 404);
  const [history, onchain] = await Promise.all([readHistory(row.symbol, 24), readOnchainLog()]);
  return c.json({
    row,
    generatedAt: board.generatedAt,
    marketClosed: board.marketClosed,
    history,
    onchain: onchain.filter((e) => e.symbol === row.symbol).slice(-20).reverse(),
    disclaimer: DISCLAIMER,
  });
});

app.get('/api/history/:symbol', async (c) => {
  const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 24) || 24, 1), 24 * 14);
  return c.json({ symbol: c.req.param('symbol').toUpperCase(), points: await readHistory(c.req.param('symbol').toUpperCase(), hours) });
});

app.get('/api/onchain', async (c) =>
  c.json({
    chainId: BASE_SEPOLIA_ID,
    registry: process.env.STOCKGUARD_REGISTRY_ADDRESS || null,
    sentinel: process.env.STOCKGUARD_RSC_ADDRESS || null,
    callbackProxy: REACTIVE_CALLBACK_PROXY[BASE_SEPOLIA_ID],
    events: (await readOnchainLog()).slice(-100).reverse(),
  }),
);

app.get('/api/sentinel', async (c) => {
  const s = await readSentinelState();
  if (!s) return c.json({ sentinel: null, note: 'Worker has not checked the Reactive sentinel yet.' });
  const { samples, ...rest } = s; // keep the payload small; samples only feed the burn rate
  return c.json({ sentinel: { ...rest, ageSec: Math.round((Date.now() - s.updatedAt) / 1000), samples: samples.length } });
});

app.get('/api/alerts', async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 500);
  const [records, chain] = await Promise.all([readAuditRecords(limit), verifyAuditChain()]);
  return c.json({ chain, records });
});

// ------------------------------------------------------------------ shareable token check (/api/c/:address)
// GET /api/c/<address>      HTML page whose link preview shows the verdict (paste it in X / Telegram / Discord)
// GET /api/check/<address>  the same verdict as JSON
// Results are cached for 60 s per address so a shared link going viral does not hammer DexScreener.
const PUBLIC_ORIGIN = (process.env.PUBLIC_APP_URL?.trim() || 'https://stockguard.dev').replace(/\/+$/, '');
const checkCache = new Map<string, { at: number; data: CheckData }>();

async function checkToken(address: string): Promise<CheckData> {
  const key = address.toLowerCase();
  const hit = checkCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const registry = await getOfficialRegistry();
  let data: CheckData;
  let lookupComplete = true; // false when an onchain lookup failed: don't cache a "not paired" we could not confirm
  if (registry.source === 'unavailable') {
    data = { address, verdict: 'UNAVAILABLE', checkedAt: Date.now() };
  } else {
    const official = findOfficial(address, registry.assets);
    if (!official) {
      const pairedResult = await pairedCheck(address, registry.assets);
      lookupComplete = pairedResult.complete;
      data = pairedResult.data ?? { address, verdict: 'NOT_OFFICIAL', checkedAt: Date.now(), ...(lookupComplete ? {} : { pairingUnchecked: true }) };
    } else {
      // DexScreener sometimes misses a call; fall back to the worker's last poll (board.json, ≤ a few minutes old)
      // so a shared card never says "n/a" for a stock we are quoting every minute.
      let quote = await fetchDexQuote(address).catch(() => null);
      if (!quote) {
        const board = await readBoard().catch(() => null);
        const row = board?.rows.find((r) => r.address.toLowerCase() === address.toLowerCase());
        const ageMs = board ? Date.now() - board.generatedAt : Infinity;
        if (row?.dexUsd && ageMs < 10 * 60_000) {
          quote = { priceUsd: row.dexUsd, liquidityUsd: row.liquidityUsd, volume24hUsd: row.volume24hUsd, pairAddress: '', dexId: row.dexId ?? 'dex', url: row.pairUrl, source: 'dexscreener', fetchedAt: board!.generatedAt };
        }
      }
      let grade: string | null = null;
      if (official.navPriceUsd && quote) {
        try {
          grade = evaluateTokenizedStockRisk({
            contractAddress: address,
            officialRegistry: registry.assets,
            navPriceUsd: official.navPriceUsd,
            dexPriceUsd: quote.priceUsd,
            poolLiquidityUsd: quote.liquidityUsd,
            isMarketClosed: isUsMarketClosed(),
            navUpdatedAt: official.navUpdatedAt,
          }).grade;
        } catch {
          grade = null;
        }
      }
      data = {
        address,
        verdict: 'OFFICIAL',
        symbol: official.ticker,
        name: official.name,
        nav: official.navPriceUsd ?? null,
        dexPrice: quote?.priceUsd ?? null,
        dexName: quote?.dexId ?? null,
        liquidityUsd: quote?.liquidityUsd ?? null,
        grade,
        marketClosed: isUsMarketClosed(),
        checkedAt: Date.now(),
      };
    }
  }
  // cache only complete answers; an OFFICIAL row without a DEX price is retried on the next request
  const incomplete = !lookupComplete || data.verdict === 'UNAVAILABLE' || (data.verdict === 'OFFICIAL' && data.dexPrice == null) || (data.verdict === 'PAIRED' && data.paired?.dexPrice == null);
  if (!incomplete) {
    if (checkCache.size > 2_000) checkCache.clear();
    checkCache.set(key, { at: Date.now(), data });
  }
  return data;
}

/**
 * A launch token (Clanker, Bankr, BaseStonk, Feel.cash, Sento…) launched against an official tokenized stock:
 * find the stock and check it. Two sources, asked together:
 *  1. DexScreener: the most liquid Base pool whose other side is on the official list (any launchpad, with stats).
 *  2. Onchain, for Clanker launches: the pair recorded at launch (see clanker.ts). It covers pools DexScreener does
 *     not list, e.g. a launch nobody has traded yet. No minimum liquidity or volume in either.
 */
async function pairedCheck(address: string, assets: Parameters<typeof findOfficial>[1]): Promise<{ data: CheckData | null; complete: boolean }> {
  const me = address.toLowerCase();
  const [pairs, { launch, complete }] = await Promise.all([fetchTokenPairs(me), clankerLaunch(me)]);
  for (const p of pairs) {
    const selfIsBase = p.base.address === me;
    if (!selfIsBase && p.quote.address !== me) continue;
    const self = selfIsBase ? p.base : p.quote;
    const other = selfIsBase ? p.quote : p.base;
    if (!findOfficial(other.address, assets)) continue;
    const paired = await checkToken(other.address);
    if (paired.verdict !== 'OFFICIAL') continue;
    return {
      complete,
      data: {
        address,
        verdict: 'PAIRED',
        symbol: self.symbol,
        name: self.name,
        checkedAt: Date.now(),
        launch: {
          symbol: self.symbol,
          name: self.name,
          launchpad: launch?.launchpad ?? null,
          pairSource: 'dexscreener',
          pairAddress: p.pairAddress,
          dexId: p.dexId,
          url: p.url,
          priceUsd: selfIsBase ? p.priceUsd : null,
          liquidityUsd: p.liquidityUsd,
          volume24hUsd: p.volume24hUsd,
        },
        paired,
      },
    };
  }
  if (launch?.pairedToken && findOfficial(launch.pairedToken, assets)) {
    const paired = await checkToken(launch.pairedToken);
    if (paired.verdict === 'OFFICIAL') {
      return {
        complete,
        data: {
          address,
          verdict: 'PAIRED',
          symbol: launch.symbol,
          name: launch.name,
          checkedAt: Date.now(),
          launch: { symbol: launch.symbol, name: launch.name, launchpad: launch.launchpad, pairSource: 'onchain', pairAddress: null, dexId: 'uniswap', url: null, priceUsd: null, liquidityUsd: null, volume24hUsd: null },
          paired,
        },
      };
    }
  }
  return { data: null, complete };
}

/** The stock whose breaker matters for this check: the token itself, or the stock a launch token is paired with. */
const breakerAssetOf = (d: CheckData) => (d.verdict === 'OFFICIAL' ? d.address : d.verdict === 'PAIRED' ? d.paired?.address ?? null : null);

/**
 * The page and its preview image must show the SAME numbers. X and Telegram fetch the page, then the image a few
 * seconds later; between the two the live gap can move (we saw -0.30% in the image under a +0.65% title). So the
 * page pins its snapshot under `${address}:${checkedAt}` and points og:image at ?t=<checkedAt>; the image
 * endpoint renders that exact snapshot when it still has it (10 min), and only falls back to a fresh check.
 */
type Snapshot = { data: CheckData; breaker: BreakerView | null };
const snapshots = new Map<string, { at: number; snap: Snapshot }>();
const SNAP_TTL_MS = 10 * 60_000;
function pinSnapshot(address: string, snap: Snapshot) {
  if (snapshots.size > 2_000) for (const [k, v] of snapshots) if (Date.now() - v.at > SNAP_TTL_MS) snapshots.delete(k);
  if (snapshots.size > 2_000) snapshots.clear();
  snapshots.set(`${address.toLowerCase()}:${snap.data.checkedAt}`, { at: Date.now(), snap });
}

app.get('/api/c/:address', async (c) => {
  const address = c.req.param('address').trim();
  if (!isEvmAddress(address)) return c.redirect('/', 302);
  bump('scans', c);
  const data = await checkToken(address);
  const asset = breakerAssetOf(data);
  const breaker = asset ? await breakerFor(asset) : null;
  pinSnapshot(address, { data, breaker });
  c.header('Cache-Control', 'public, max-age=60');
  return c.html(renderCheckPage(data, PUBLIC_ORIGIN, breaker));
});

// GET /api/og/c/<address>.png[?t=<checkedAt>]  link-preview image for a Check (verdict, gap, breaker drawn in)
const ogCache = new Map<string, { at: number; png: Buffer }>();
app.get('/api/og/c/:file', async (c) => {
  const address = c.req.param('file').replace(/\.png$/i, '').trim();
  if (!isEvmAddress(address)) return c.redirect('/og-image.png', 302);
  const t = /^\d{10,14}$/.test(c.req.query('t') ?? '') ? c.req.query('t')! : '';
  const pinned = t ? snapshots.get(`${address.toLowerCase()}:${t}`) : undefined;
  const key = pinned ? `${address.toLowerCase()}:${t}` : address.toLowerCase();
  const hit = ogCache.get(key);
  let png = hit && Date.now() - hit.at < 60_000 ? hit.png : null;
  if (!png) {
    try {
      let snap = pinned?.snap;
      if (!snap) {
        const data = await checkToken(address);
        const asset = breakerAssetOf(data);
        snap = { data, breaker: asset ? await breakerFor(asset) : null };
      }
      png = await renderCheckCard(snap.data, snap.breaker);
      if (ogCache.size > 500) ogCache.clear();
      ogCache.set(key, { at: Date.now(), png });
    } catch (err) {
      console.error('[og]', err instanceof Error ? err.message : err);
      return c.redirect('/og-image.png', 302);
    }
  }
  // a pinned snapshot never changes, so it may be cached for long; the unpinned image follows the live check
  return c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png', 'Cache-Control': pinned ? 'public, max-age=86400, immutable' : 'public, max-age=60' });
});

app.get('/api/check/:address', async (c) => {
  const address = c.req.param('address').trim();
  if (!isEvmAddress(address)) return c.json({ error: 'address must be a 0x… 20-byte address' }, 400);
  bump('scans', c);
  const data = await checkToken(address);
  const h = headline(data);
  const asset = breakerAssetOf(data);
  const breaker = asset ? await breakerFor(asset) : null;
  c.header('Cache-Control', 'public, max-age=60');
  return c.json({ ...data, checkedAtIso: new Date(data.checkedAt).toISOString(), gapPct: gapPct(data), headline: h.title, detail: h.detail, breaker, share: `${PUBLIC_ORIGIN}/api/c/${address}`, disclaimer: DISCLAIMER });
});

app.post('/api/scan', async (c) => {
  let body: { address?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'JSON body required' }, 400);
  }
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  if (!isEvmAddress(address)) return c.json({ error: 'address must be a 0x… 20-byte address' }, 400);
  bump('scans', c);

  const registry = await getOfficialRegistry();
  if (registry.source === 'unavailable') return c.json({ error: 'Official list unavailable right now', detail: registry.error }, 503);
  const official = findOfficial(address, registry.assets);
  if (!official) {
    return c.json({
      address,
      verdict: 'NOT_OFFICIAL',
      message: 'This address is not in the Coinbase Tokenized Stocks list for Base. Treat any "tokenized stock" at this address as unverified.',
      registryFetchedAt: registry.fetchedAt,
      disclaimer: DISCLAIMER,
    });
  }
  const quote = await fetchDexQuote(address);
  if (!official.navPriceUsd || !quote) {
    return c.json({ address, verdict: 'OFFICIAL', symbol: official.ticker, name: official.name, nav: official.navPriceUsd ?? null, dex: quote, message: 'Official token. No DEX price comparison available right now.', disclaimer: DISCLAIMER });
  }
  const result = evaluateTokenizedStockRisk({
    contractAddress: address,
    officialRegistry: registry.assets,
    navPriceUsd: official.navPriceUsd,
    dexPriceUsd: quote.priceUsd,
    poolLiquidityUsd: quote.liquidityUsd,
    isMarketClosed: isUsMarketClosed(),
    navUpdatedAt: official.navUpdatedAt,
  });
  return c.json({ address, verdict: 'OFFICIAL', symbol: official.ticker, name: official.name, nav: official.navPriceUsd, dex: quote, result, reportHash: computeReportHash(result), disclaimer: DISCLAIMER });
});

app.get('/api/agent', (c) =>
  c.json({
    name: 'StockGuard risk check',
    description: 'NAV-vs-DEX deviation, grade and risk flags for Coinbase tokenized stocks on Base. Read-only.',
    endpoint: '/api/agent/risk?symbol=<TICKER>',
    payment: x402Enabled ? { protocol: 'x402', scheme: 'exact', network: X402_NETWORK, price: X402_PRICE } : null,
    status: x402Enabled ? 'live' : 'disabled (X402_PAY_TO not set)',
    freeAlternative: '/api/board',
    disclaimer: DISCLAIMER,
  }),
);

app.get('/api/agent/risk', async (c) => {
  if (!x402Enabled) return c.json({ error: 'x402 is not configured on this server (X402_PAY_TO).' }, 503);
  const { board, res } = await boardOr503(c);
  if (!board) return res;
  const symbol = (c.req.query('symbol') ?? '').toUpperCase();
  const row = board.rows.find((r) => r.symbol.toUpperCase() === symbol);
  if (!row) return c.json({ error: 'Unknown symbol', known: board.rows.map((r) => r.symbol) }, 404);
  bump('agentPaid', c);
  const payload = { row, generatedAt: board.generatedAt, marketClosed: board.marketClosed };
  return c.json({ ...payload, reportHash: computeReportHash(payload), disclaimer: DISCLAIMER });
});

app.get('/api/usage', (c) => {
  const days = Math.min(Math.max(Number(c.req.query('days') ?? 14) || 14, 1), 90);
  rollDay();
  flushUsage();
  let files: string[] = [];
  try {
    files = readdirSync(path.join(dataDir(), 'usage')).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(-days);
  } catch {
    /* no usage yet */
  }
  const rows = files.map((f) => {
    let d: Partial<DayUsage> = {};
    try {
      d = JSON.parse(readFileSync(path.join(dataDir(), 'usage', f), 'utf8')) as Partial<DayUsage>;
    } catch {
      /* unreadable day */
    }
    const clients = d.clients && typeof d.clients === 'object' ? d.clients : {};
    return {
      day: f.slice(0, 10),
      visitors: Number(d.visitors) || 0,
      boardRequests: Number(d.boardRequests) || 0,
      scans: Number(d.scans) || 0,
      agentPaid: Number(d.agentPaid) || 0,
      integrations: Object.keys(clients).length,
      integrationCalls: Object.values(clients).reduce((a, b) => a + (Number(b) || 0), 0),
    };
  });
  return c.json({
    days: rows,
    note: 'Visitors are counted with a salted hash of IP + user agent (no raw IPs stored). Integrations are callers that send ?client= or X-StockGuard-Client; names are not published.',
  });
});

// ------------------------------------------------------------------ public traction board (/usage)
// One call for the public usage page: daily usage, all-time totals, and on-chain activity.
// Integration names stay private unless the partner agreed to be named (USAGE_PUBLIC_CLIENTS=a,b).
const PUBLIC_CLIENTS = new Set(
  (process.env.USAGE_PUBLIC_CLIENTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
// Our own pages and the docs placeholder also send ?client=; they are not external usage, so the board leaves them out.
const INTERNAL_CLIENTS = new Set(
  (process.env.USAGE_INTERNAL_CLIENTS ?? 'swapcheck-demo,your-app,test,stockguard')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const chainIndex = createChainIndex({
  // log scans need a wide eth_getLogs range; some keyed RPCs allow only 200 blocks, so this has its own URL
  rpcUrl: process.env.CHAIN_INDEX_RPC_URL?.trim() || 'https://sepolia.base.org',
  registry: process.env.STOCKGUARD_REGISTRY_ADDRESS?.trim() || null,
  dataDir: dataDir(),
  chainId: BASE_SEPOLIA_ID,
  network: 'Base Sepolia',
  fromBlock: Number(process.env.STOCKGUARD_REGISTRY_FROM_BLOCK) || undefined,
  since: process.env.STOCKGUARD_REGISTRY_SINCE?.trim() || undefined,
});
chainIndex.start();

// On-chain breaker state for /api/check: what a contract calling isHealthy(asset) sees right now (cached 30 s).
const SEPOLIA_SCAN = 'https://sepolia.basescan.org';
type BreakerJson = BreakerView & {
  network: string;
  chainId: number;
  registry: string;
  call: string;
  healthy: boolean | null;
  readAt: string;
  lastIncident: (NonNullable<BreakerView['lastIncident']> & { type: string; alertTx: string | null; clearTx: string | null; alertTxHash: string | null; clearTxHash: string | null }) | null;
};
const breakerCache = new Map<string, { at: number; data: BreakerJson }>();
async function breakerFor(address: string): Promise<BreakerJson | null> {
  const key = address.toLowerCase();
  const hit = breakerCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.data;
  const registry = process.env.STOCKGUARD_REGISTRY_ADDRESS?.trim() || null;
  if (!registry) return null;
  let h: { healthy: boolean | null; registered?: boolean | null; breakerActive?: boolean | null; last: import('./chain-index.js').Incident | null };
  try {
    h = await chainIndex.health(key);
  } catch {
    h = { healthy: null, last: null };
  }
  const tx = (hash: string | null) => (hash ? `${SEPOLIA_SCAN}/tx/${hash}` : null);
  const data: BreakerJson = {
    network: 'Base Sepolia',
    chainId: BASE_SEPOLIA_ID,
    registry,
    registryUrl: `${SEPOLIA_SCAN}/address/${registry}`,
    call: 'isHealthy(address asset) returns (bool)',
    healthy: h.healthy,
    readAt: new Date().toISOString(),   // when this breaker state was read onchain (cached up to 30 s)
    // TRIPPED only when the breaker itself is on; an asset the registry doesn't cover yet is NOT_REGISTERED
    state:
      h.healthy == null ? 'UNKNOWN'
      : h.registered === false ? 'NOT_REGISTERED'
      : h.breakerActive === true ? 'TRIPPED'
      : h.healthy ? 'CLEAR'
      : h.breakerActive === false ? 'WATCH'
      : 'TRIPPED',
    lastIncident: h.last
      ? {
          type: h.last.type,
          start: new Date(h.last.start * 1000).toISOString(),
          end: h.last.end ? new Date(h.last.end * 1000).toISOString() : null,
          peakGapPct: h.last.peakBps != null ? h.last.peakBps / 100 : null,
          alertTx: tx(h.last.startTx),
          clearTx: tx(h.last.clearTx),
          alertTxHash: h.last.startTx ?? null,
          clearTxHash: h.last.clearTx ?? null,
          card: `${PUBLIC_ORIGIN}/api/i/${h.last.startTx}`,
        }
      : null,
  };
  if (breakerCache.size > 2_000) breakerCache.clear();
  breakerCache.set(key, { at: Date.now(), data });
  return data;
}

// GET /api/i/<tx>  shareable card for one on-chain incident (any of its alert or clear tx hashes)
app.get('/api/i/:tx', async (c) => {
  const tx = c.req.param('tx').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return c.redirect('/usage/', 302);
  const inc = chainIndex.incident(tx);
  if (!inc) return c.redirect('/usage/', 302);
  const board = await readBoard();
  const symbol = (board?.rows ?? []).find((r) => r.address.toLowerCase() === inc.asset)?.symbol ?? inc.asset.slice(0, 10);
  c.header('Cache-Control', 'public, max-age=300');
  return c.html(renderIncidentPage({ ...inc, symbol }, PUBLIC_ORIGIN, 'https://sepolia.basescan.org/tx/'));
});

app.get('/api/traction', async (c) => {
  rollDay();
  flushUsage();
  let files: string[] = [];
  try {
    files = readdirSync(path.join(dataDir(), 'usage')).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch {
    /* no usage yet */
  }
  const allClients = new Map<string, number>();
  const days = files.map((f) => {
    let d: Partial<DayUsage> = {};
    try {
      d = JSON.parse(readFileSync(path.join(dataDir(), 'usage', f), 'utf8')) as Partial<DayUsage>;
    } catch {
      /* unreadable day */
    }
    const clients = d.clients && typeof d.clients === 'object' ? d.clients : {};
    let integrationCalls = 0;
    let integrations = 0;
    let internalCalls = 0;
    for (const [name, n] of Object.entries(clients)) {
      const v = Number(n) || 0;
      if (INTERNAL_CLIENTS.has(name)) {
        internalCalls += v;
        continue;
      }
      integrations++;
      integrationCalls += v;
      allClients.set(name, (allClients.get(name) ?? 0) + v);
    }
    return {
      day: f.slice(0, 10),
      visitors: Number(d.visitors) || 0,
      apiRequests: Number(d.boardRequests) || 0,
      scans: Number(d.scans) || 0,
      paidAgentCalls: Number(d.agentPaid) || 0,
      integrations,
      integrationCalls,
      internalCalls,
    };
  });
  const sum = (k: 'visitors' | 'apiRequests' | 'scans' | 'paidAgentCalls' | 'integrationCalls' | 'internalCalls') =>
    days.reduce((a, d) => a + d[k], 0);

  const board = await readBoard();
  const symbolOf = new Map((board?.rows ?? []).map((r) => [r.address.toLowerCase(), r.symbol]));
  const chain = chainIndex.stats();
  c.header('Cache-Control', 'public, max-age=60');
  return c.json({
    generatedAt: Date.now(),
    since: days[0]?.day ?? null,
    totals: {
      visitors: sum('visitors'),
      apiRequests: sum('apiRequests'),
      scans: sum('scans'),
      paidAgentCalls: sum('paidAgentCalls'),
      integrationCalls: sum('integrationCalls'),
      integrations: allClients.size,
      excludedOwnCalls: sum('internalCalls'),
    },
    namedIntegrations: [...allClients.entries()]
      .filter(([name]) => PUBLIC_CLIENTS.has(name))
      .map(([name, calls]) => ({ name, calls }))
      .sort((a, b) => b.calls - a.calls),
    days: days.slice(-30),
    onchain: chain
      ? {
          source: 'registry events read from the chain (eth_getLogs)',
          chainId: chain.chainId,
          network: chain.network,
          registry: chain.registry,
          indexedToBlock: chain.indexedToBlock,
          indexing: false,
          priceReports: chain.priceReports,
          realIncidents: chain.realIncidents,
          realConfirmations: chain.realConfirmations,
          realTrips: chain.realTrips,
          openIncidents: chain.openIncidents,
          watchdogIncidents: chain.watchdogIncidents,
          drillIncidents: chain.drillIncidents,
          clears: chain.clears,
          firstEventAt: chain.firstEventAt,
          incidents: chain.incidents.map((i) => ({ ...i, symbol: symbolOf.get(i.asset) ?? i.asset.slice(0, 10) })),
          lastError: chain.lastError,
        }
      : { indexing: true, network: 'Base Sepolia', chainId: BASE_SEPOLIA_ID, registry: process.env.STOCKGUARD_REGISTRY_ADDRESS || null, ...chainIndex.status() },
    note:
      'Visitors are counted with a salted hash of IP + user agent; no raw IPs are stored. Integrations are callers that identify themselves with ?client= or X-StockGuard-Client; a name is shown only with the partner\'s consent. Calls from our own demo pages and the docs placeholder (your-app) are excluded. On-chain counts are read from the registry\'s own events on Base Sepolia, not from our logs. An incident runs from the first alert to the breaker clearing; while a gap persists the reporter re-confirms it on-chain, and those confirmations are counted inside the incident, not as new alerts. Drills (synthetic prices, labelled DRILL) and watchdog trips are counted separately and never as real incidents.',
  });
});

registerXl(app);
registerBilling(app, { checkToken });

app.notFound((c) => c.json({ error: 'Not found' }, 404));

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`[api] http://localhost:${info.port}  x402 ${x402Enabled ? `on (${X402_NETWORK}, ${X402_PRICE})` : 'off'}`);
});
