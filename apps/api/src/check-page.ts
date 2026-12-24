/**
 * Shareable "Check" page: https://stockguard.dev/api/c/<address>
 *
 * One URL per token address that anyone can paste into X, Telegram or Discord. The link preview (og:title /
 * og:description) carries the verdict, so the answer is visible before anyone clicks. Served by the API (Caddy
 * already proxies /api/*), so no web-server change is needed. Everything interpolated is escaped.
 */
/** A launch token (Clanker, Bankr, BaseStonk…) whose pool is paired with an official tokenized stock. */
export interface LaunchInfo {
  symbol: string | null;
  name: string | null;
  launchpad: string | null; // 'Clanker v5' etc. when an official Clanker factory deployed it (checked onchain); null when unknown
  /** Where the pairing was read: a DexScreener pool, or the launch itself onchain (then there are no market stats yet). */
  pairSource: 'dexscreener' | 'onchain';
  pairAddress: string | null;
  dexId: string;
  url: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
}

/** What a contract calling isHealthy(asset) sees right now. */
export interface BreakerView {
  state: 'CLEAR' | 'TRIPPED' | 'WATCH' | 'NOT_REGISTERED' | 'UNKNOWN';
  registryUrl: string;
  lastIncident: { start: string; end: string | null; peakGapPct: number | null; card: string } | null;
}

export interface CheckData {
  address: string;
  verdict: 'OFFICIAL' | 'PAIRED' | 'NOT_OFFICIAL' | 'UNAVAILABLE';
  /** NOT_OFFICIAL only: the onchain pair lookup failed, so this may still be a launch token paired with a stock. */
  pairingUnchecked?: boolean;
  /** PAIRED only: the launch token itself, and the official stock it is paired with (a full OFFICIAL check). */
  launch?: LaunchInfo;
  paired?: CheckData;
  symbol?: string | null;
  name?: string | null;
  nav?: number | null;
  dexPrice?: number | null;
  dexName?: string | null;
  liquidityUsd?: number | null;
  grade?: string | null;
  marketClosed?: boolean;
  checkedAt: number;
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

/** $378,324 · $64.53 · $0.00001065 (tiny launch-token prices keep 4 significant digits) */
const usd = (n: number | null | undefined) =>
  n == null
    ? '—'
    : '$' +
      (n >= 1000
        ? Math.round(n).toLocaleString('en-US')
        : n >= 1
          ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          : n === 0
            ? '0'
            : Number(n.toPrecision(4)).toString());

export function gapPct(d: CheckData): number | null {
  if (d.verdict === 'PAIRED') return d.paired ? gapPct(d.paired) : null;
  if (!d.nav || !d.dexPrice) return null;
  return ((d.dexPrice - d.nav) / d.nav) * 100;
}

/** One line used for the link preview, the page headline and the share text. */
export function headline(d: CheckData): { title: string; detail: string; tone: 'ok' | 'warn' | 'bad' } {
  const short = d.address.slice(0, 6) + '…' + d.address.slice(-4);
  if (d.verdict === 'NOT_OFFICIAL') {
    return {
      title: `✗ ${short} is NOT an official tokenized stock`,
      detail: d.pairingUnchecked
        ? 'Not in the Coinbase Tokenized Stocks list for Base. We could not check right now whether it is a launch token paired with one: try again in a minute.'
        : 'This address is not in the Coinbase Tokenized Stocks list for Base. Treat any "stock" token here as unverified.',
      tone: 'bad',
    };
  }
  if (d.verdict === 'UNAVAILABLE') {
    return { title: `Check unavailable for ${short}`, detail: 'The official list could not be read right now. Try again in a minute.', tone: 'warn' };
  }
  if (d.verdict === 'PAIRED' && d.paired && d.launch) {
    const p = d.paired;
    const g = gapPct(p);
    const gs = g == null ? null : `${g > 0 ? '+' : ''}${g.toFixed(2)}%`;
    const big = g != null && Math.abs(g) >= 2;
    const tick = d.launch.symbol ? `$${d.launch.symbol}` : short;
    const pad = d.launch.launchpad ? `${d.launch.launchpad} token ` : 'Token ';
    // no ✓ here: the check is about the pair asset, it says nothing about the launch token itself
    return {
      title: `${big ? '⚠ ' : ''}${tick} is paired with ${p.symbol}${gs ? ` · ${p.symbol} ${gs} vs NAV` : ''}`,
      detail:
        `${pad}${tick} trades against ${p.symbol} (${p.name ?? 'official Coinbase tokenized stock'}). ` +
        (gs
          ? `Its pair asset is ${gs} vs NAV${big ? ': part of this pool\'s value is a stock token trading off its real price' : ''}${p.marketClosed ? ' (US market closed)' : ''}.`
          : 'No live DEX price for the pair asset right now.'),
      tone: big ? 'warn' : 'ok',
    };
  }
  const g = gapPct(d);
  const who = `${d.symbol ?? 'Token'}${d.name ? ` (${d.name})` : ''}`;
  if (g == null) return { title: `✓ Official: ${who}`, detail: 'Official Coinbase tokenized stock on Base. No live DEX price to compare right now.', tone: 'ok' };
  const gs = `${g > 0 ? '+' : ''}${g.toFixed(2)}%`;
  const big = Math.abs(g) >= 2;
  return {
    title: `✓ Official: ${d.symbol} · DEX ${gs} vs NAV${big ? ' ⚠' : ''}`,
    detail: `${who} is an official Coinbase tokenized stock. Its deepest Base pool trades ${gs} vs NAV${d.marketClosed ? ' (US market closed: NAV is the last close)' : ''}.`,
    tone: big ? 'warn' : 'ok',
  };
}

export function renderCheckPage(d: CheckData, origin: string, breaker: BreakerView | null = null): string {
  const h = headline(d);
  const g = gapPct(d);
  const stock = d.verdict === 'PAIRED' ? d.paired ?? null : d.verdict === 'OFFICIAL' ? d : null;
  const url = `${origin}/api/c/${d.address}`;
  const shareText = `${h.title}\n\nChecked with StockGuard:`;
  const intent = `https://x.com/intent/post?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(url)}`;
  const color = h.tone === 'ok' ? '#3ccf8e' : h.tone === 'warn' ? '#f2b84b' : '#ff5c5c';
  const launchRows =
    d.verdict === 'PAIRED' && d.launch
      ? `<h2>Launch token</h2><dl>
          <dt>Token</dt><dd>${esc(d.launch.symbol ? '$' + d.launch.symbol : '—')}${d.launch.name ? ` · ${esc(d.launch.name)}` : ''}</dd>
          ${d.launch.launchpad ? `<dt>Launchpad</dt><dd>${esc(d.launch.launchpad)}</dd>` : ''}
          <dt>Paired with</dt><dd>${esc(stock?.symbol)} <span class="dim">· ${esc(d.launch.dexId)}</span></dd>
          ${
            d.launch.pairSource === 'onchain'
              ? '<dt>Market data</dt><dd class="dim">not indexed yet · pair read onchain</dd>'
              : `<dt>Pool liquidity</dt><dd>${usd(d.launch.liquidityUsd)}</dd>
          <dt>24h volume</dt><dd>${usd(d.launch.volume24hUsd)}</dd>`
          }
          ${d.launch.url ? `<dt>Pool</dt><dd><a href="${esc(d.launch.url)}" target="_blank" rel="noopener">DexScreener ↗</a></dd>` : ''}
        </dl><p class="note">StockGuard checks the stock this token trades against, not the token itself.</p><h2>Pair asset health</h2>`
      : '';
  const stockRows = stock
    ? `<dl>
          <dt>Stock token</dt><dd>${esc(stock.symbol)} · ${esc(stock.name)}</dd>
          <dt>NAV (Coinbase)</dt><dd>${usd(stock.nav)}</dd>
          <dt>DEX price</dt><dd>${usd(stock.dexPrice)}${stock.dexName ? ` <span class="dim">· ${esc(stock.dexName)}</span>` : ''}</dd>
          <dt>Gap vs NAV</dt><dd style="color:${color}">${g == null ? '—' : `${g > 0 ? '+' : ''}${g.toFixed(2)}%`}</dd>
          <dt>Pool liquidity</dt><dd>${stock.liquidityUsd == null ? '—' : usd(stock.liquidityUsd)}</dd>
          ${stock.grade ? `<dt>Grade</dt><dd>${esc(stock.grade)}</dd>` : ''}
          <dt>US market</dt><dd>${stock.marketClosed ? 'closed (NAV = last close)' : 'open'}</dd>
          ${
            breaker
              ? `<dt>Onchain breaker</dt><dd><a href="${esc(breaker.registryUrl)}" target="_blank" rel="noopener" style="color:${breaker.state === 'TRIPPED' ? '#ff5c5c' : breaker.state === 'CLEAR' ? '#3ccf8e' : 'inherit'}">${esc(breaker.state)}</a> <span class="dim">· Base Sepolia</span></dd>` +
                (breaker.lastIncident
                  ? `<dt>Last depeg</dt><dd><a href="${esc(breaker.lastIncident.card)}">${breaker.lastIncident.peakGapPct != null ? `peak ${breaker.lastIncident.peakGapPct.toFixed(2)}%` : 'incident'} · ${esc(breaker.lastIncident.start.slice(0, 10))}${breaker.lastIncident.end ? ', cleared' : ', open'} ↗</a></dd>`
                  : '')
              : ''
          }
        </dl>`
    : '';
  const rows = launchRows + stockRows;
  const when = new Date(d.checkedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(h.title)} · StockGuard</title>
<meta name="description" content="${esc(h.detail)}" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${esc(url)}" />
<meta property="og:title" content="${esc(h.title)}" />
<meta property="og:description" content="${esc(h.detail)}" />
<meta property="og:image" content="${esc(origin)}/api/og/c/${esc(d.address)}.png?t=${d.checkedAt}" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:site" content="@kailog_dev" />
<meta name="twitter:title" content="${esc(h.title)}" />
<meta name="twitter:description" content="${esc(h.detail)}" />
<meta name="twitter:image" content="${esc(origin)}/api/og/c/${esc(d.address)}.png?t=${d.checkedAt}" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<style>
  :root { --bg:#0b0d10; --panel:#12161b; --line:#222932; --text:#e6e9ee; --dim:#8b95a3; --faint:#5a6472; --accent:#f2c14e; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  .wrap { max-width:640px; margin:0 auto; padding:32px 20px 48px; }
  a { color:inherit; }
  .brand { display:flex; align-items:center; gap:10px; text-decoration:none; color:var(--dim); font-size:14px; }
  .brand img { padding:4px; border:1px solid var(--line); border-radius:8px; background:var(--panel); }
  .card { margin-top:18px; background:var(--panel); border:1px solid var(--line); border-top:4px solid ${color}; border-radius:14px; padding:22px; }
  h1 { margin:0; font-size:22px; line-height:1.3; color:${color}; text-wrap:balance; }
  .detail { color:var(--dim); margin:10px 0 0; }
  .addr { font:12.5px ui-monospace,Menlo,monospace; color:var(--faint); word-break:break-all; margin-top:12px; }
  dl { display:grid; grid-template-columns:auto 1fr; gap:6px 16px; margin:18px 0 0; font-size:14px; }
  dt { color:var(--dim); } dd { margin:0; font-family:ui-monospace,Menlo,monospace; text-align:right; }
  .dim { color:var(--faint); }
  .note { margin:10px 0 0; font-size:12.5px; color:var(--faint); }
  h2 { margin:20px 0 0; font-size:12px; letter-spacing:.08em; text-transform:uppercase; color:var(--faint); }
  .actions { display:flex; flex-wrap:wrap; gap:10px; margin-top:18px; }
  .btn { display:inline-block; padding:9px 14px; border-radius:9px; border:1px solid var(--line); text-decoration:none; font-size:14px; font-weight:600; }
  .btn.primary { background:var(--accent); color:#111; border-color:var(--accent); }
  form { display:flex; gap:8px; margin-top:22px; }
  input { flex:1; min-width:0; background:var(--bg); color:var(--text); border:1px solid var(--line); border-radius:9px; padding:9px 12px; font:13px ui-monospace,Menlo,monospace; }
  button { background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:9px; padding:9px 14px; font-weight:600; cursor:pointer; }
  .foot { margin-top:26px; color:var(--faint); font-size:12.5px; }
</style></head>
<body><div class="wrap">
  <a class="brand" href="/"><img src="/logo-mark.svg" width="26" height="26" alt="" />StockGuard · token check</a>
  <div class="card">
    <h1>${esc(h.title)}</h1>
    <p class="detail">${esc(h.detail)}</p>
    <div class="addr">${esc(d.address)} · checked ${esc(when)}</div>
    ${rows}
    <div class="actions">
      <a class="btn primary" href="${esc(intent)}" target="_blank" rel="noopener">Share on X</a>
      <a class="btn" href="https://basescan.org/token/${esc(d.address)}" target="_blank" rel="noopener">Basescan</a>
      <a class="btn" href="/pricing/">Get alerts for this →</a>
    </div>
  </div>
  <form onsubmit="var a=this.a.value.trim(); if(/^0x[0-9a-fA-F]{40}$/.test(a)){location.href='/api/c/'+a;} return false;">
    <input name="a" placeholder="Stock token, or a Clanker token paired with one: 0x…" autocomplete="off" />
    <button type="submit">Check</button>
  </form>
  <p class="foot">Checked live against the official Coinbase Tokenized Stocks list and the deepest Base DEX pool. Launch tokens (Clanker, Bankr, BaseStonk…) are checked through the stock they are paired with. Market-integrity data only, not trading or investment advice. Coinbase tokenized stocks are not offered to US persons. JSON: <a href="/api/check/${esc(d.address)}">/api/check/${esc(d.address.slice(0, 8))}…</a></p>
</div></body></html>`;
}
