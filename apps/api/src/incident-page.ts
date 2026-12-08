/**
 * Shareable incident card: https://stockguard.dev/api/i/<alert tx hash>
 *
 * A trading bot shares "I made $80". StockGuard's value is the loss that did not happen, which nobody posts
 * unless we draw it. One page per on-chain incident, built only from the registry's own events (no hand-entered
 * numbers): the peak gap, how long the breaker held, and what a $1,000 trade at that price meant against NAV.
 */
import type { Incident } from './chain-index.js';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

const dur = (sec: number) => {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  const h = m / 60;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;
};

/**
 * How far $1,000 traded at the peak price sat from NAV value. The registry event stores the gap without its sign
 * (premium or discount), so this uses the smaller of the two readings: 1000·g/(1+g) for a buy at a premium,
 * versus 1000·g for a sale at a discount. Conservative on purpose.
 */
export function offNavDollars(bps: number): number {
  const g = Math.abs(bps) / 10_000;
  return (1000 * g) / (1 + g);
}

export function incidentHeadline(i: Incident & { symbol: string }, signedBps: number | null) {
  const bps = signedBps ?? i.peakBps ?? 0;
  if (i.type === 'drill') return { title: `DRILL: ${i.symbol} breaker test (synthetic price)`, detail: 'A labelled drill with a synthetic price. Not a market event.' };
  if (i.type === 'watchdog') {
    return {
      title: `${i.symbol}: reports stopped, Reactive tripped the breaker by itself`,
      detail: `Fail-closed: with no fresh report, contracts that read isHealthy() refused this asset${i.end ? ` for ${dur(i.end - i.start)}` : ''}.`,
    };
  }
  if (i.type === 'unmatched') return { title: `${i.symbol}: breaker tripped manually by the owner`, detail: 'An owner trip with no matching alert. Not counted as a real incident.' };
  const off = offNavDollars(bps);
  const held = i.end ? `held ${dur(i.end - i.start)}` : 'still tripped';
  return {
    title: `${i.symbol} traded ${(Math.abs(bps) / 100).toFixed(2)}% away from NAV · breaker ${held}`,
    detail: `$1,000 traded at that price was ~$${off.toFixed(0)} away from its NAV value. StockGuard caught it, put it on-chain and tripped the breaker via Reactive, no keeper.`,
  };
}

export function renderIncidentPage(i: Incident & { symbol: string }, origin: string, explorer: string): string {
  const h = incidentHeadline(i, i.peakBps);
  const url = `${origin}/api/i/${i.startTx}`;
  const intent = `https://x.com/intent/post?text=${encodeURIComponent(`${h.title}\n\nOn-chain record:`)}&url=${encodeURIComponent(url)}`;
  const color = i.type === 'real' ? '#ff5c5c' : '#f2b84b';
  const when = (s: number) => new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const tx = (hash: string) => `<a href="${esc(explorer + hash)}" target="_blank" rel="noopener">${esc(hash.slice(0, 10))}…${esc(hash.slice(-6))}</a>`;
  const label = i.type === 'real' ? 'Real depeg incident' : i.type === 'watchdog' ? 'Fail-closed trip' : i.type === 'drill' ? 'Drill (synthetic)' : 'Manual trip';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(h.title)} · StockGuard</title>
<meta name="description" content="${esc(h.detail)}" />
<meta property="og:type" content="article" />
<meta property="og:url" content="${esc(url)}" />
<meta property="og:title" content="${esc(h.title)}" />
<meta property="og:description" content="${esc(h.detail)}" />
<meta property="og:image" content="${esc(origin)}/og-image.png" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:site" content="@kailog_dev" />
<meta name="twitter:title" content="${esc(h.title)}" />
<meta name="twitter:description" content="${esc(h.detail)}" />
<meta name="twitter:image" content="${esc(origin)}/og-image.png" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<style>
  :root { --bg:#0b0d10; --panel:#12161b; --line:#222932; --text:#e6e9ee; --dim:#8b95a3; --faint:#5a6472; --accent:#f2c14e; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  .wrap { max-width:640px; margin:0 auto; padding:32px 20px 48px; }
  a { color:inherit; }
  .brand { display:flex; align-items:center; gap:10px; text-decoration:none; color:var(--dim); font-size:14px; }
  .brand img { padding:4px; border:1px solid var(--line); border-radius:8px; background:var(--panel); }
  .card { margin-top:18px; background:var(--panel); border:1px solid var(--line); border-top:4px solid ${color}; border-radius:14px; padding:22px; }
  .kind { font:600 11px/1 ui-monospace,Menlo,monospace; letter-spacing:.06em; text-transform:uppercase; color:${color}; }
  h1 { margin:8px 0 0; font-size:23px; line-height:1.3; }
  .detail { color:var(--dim); margin:10px 0 0; }
  dl { display:grid; grid-template-columns:auto 1fr; gap:6px 16px; margin:18px 0 0; font-size:14px; }
  dt { color:var(--dim); } dd { margin:0; font-family:ui-monospace,Menlo,monospace; text-align:right; }
  .actions { display:flex; flex-wrap:wrap; gap:10px; margin-top:18px; }
  .btn { display:inline-block; padding:9px 14px; border-radius:9px; border:1px solid var(--line); text-decoration:none; font-size:14px; font-weight:600; }
  .btn.primary { background:var(--accent); color:#111; border-color:var(--accent); }
  .foot { margin-top:26px; color:var(--faint); font-size:12.5px; }
</style></head>
<body><div class="wrap">
  <a class="brand" href="/"><img src="/logo-mark.svg" width="26" height="26" alt="" />StockGuard · on-chain incident</a>
  <div class="card">
    <div class="kind">${esc(label)}</div>
    <h1>${esc(h.title)}</h1>
    <p class="detail">${esc(h.detail)}</p>
    <dl>
      <dt>Asset</dt><dd>${esc(i.symbol)}</dd>
      <dt>Started</dt><dd>${esc(when(i.start))}</dd>
      <dt>Cleared</dt><dd>${i.end ? esc(when(i.end)) : 'still tripped'}</dd>
      <dt>Peak gap vs NAV</dt><dd>${i.peakBps ? (i.peakBps / 100).toFixed(2) + '%' : '—'}</dd>
      <dt>On-chain confirmations</dt><dd>${i.alerts}</dd>
      <dt>Breaker trips</dt><dd>${i.trips}</dd>
      <dt>First alert tx</dt><dd>${tx(i.startTx)}</dd>
      ${i.clearTx ? `<dt>Clear tx</dt><dd>${tx(i.clearTx)}</dd>` : ''}
    </dl>
    <div class="actions">
      <a class="btn primary" href="${esc(intent)}" target="_blank" rel="noopener">Share on X</a>
      <a class="btn" href="/usage/">All incidents</a>
      <a class="btn" href="/">Live board</a>
    </div>
  </div>
  <p class="foot">Every number here comes from StockGuardRegistry events on Base Sepolia (testnet breaker), not from a hand-written report. The $1,000 figure compares the peak DEX price with NAV; it is an illustration, not a realised loss. Market-integrity data only, not trading or investment advice.</p>
</div></body></html>`;
}
