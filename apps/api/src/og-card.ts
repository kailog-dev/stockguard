/**
 * Dynamic link-preview image for a Check: https://stockguard.dev/api/og/c/<address>.png (1200×630 PNG).
 *
 * X and Telegram show og:image large, so the verdict has to be IN the picture, not only in the title line.
 * Satori lays the card out and turns text into vector paths, then resvg (WebAssembly, no native build)
 * rasterizes it. Fonts are Inter (WOFF) from @fontsource, so the server needs no system fonts.
 * Only Latin glyphs are bundled: no emoji or arrows in the card text.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import satori from 'satori';
import { Resvg, initWasm } from '@resvg/resvg-wasm';
import { gapPct, type BreakerView, type CheckData } from './check-page.js';

const require = createRequire(import.meta.url);
const font = (w: number) => readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${w}-normal.woff`));
let ready: Promise<{ name: string; data: Buffer; weight: 400 | 600 | 700; style: 'normal' }[]> | null = null;
function init() {
  ready ??= (async () => {
    await initWasm(readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
    return [
      { name: 'Inter', data: font(400), weight: 400 as const, style: 'normal' as const },
      { name: 'Inter', data: font(600), weight: 600 as const, style: 'normal' as const },
      { name: 'Inter', data: font(700), weight: 700 as const, style: 'normal' as const },
    ];
  })();
  return ready;
}

type Node = { type: string; props: Record<string, unknown> };
const h = (type: string, style: Record<string, unknown>, ...children: (Node | string | null | false)[]): Node => ({
  type,
  props: { style: { display: 'flex', ...style }, children: children.filter((c) => c !== null && c !== false) },
});

const LOGO =
  'data:image/svg+xml;base64,' +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><path d="M60 14 L94 26 V54 C94 77 79 93 60 102 C41 93 26 77 26 54 V26 Z" fill="none" stroke="#F5C451" stroke-width="7" stroke-linejoin="round"/><path d="M14 60 H40 L47 47 L55 73 L64 40 L71 60 H106" fill="none" stroke="#F5C451" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="64" cy="30" r="5.5" fill="#F04438"/></svg>',
  ).toString('base64');

const C = { bg: '#0b0d10', panel: '#12161b', line: '#222932', text: '#e6e9ee', dim: '#8b95a3', faint: '#5a6472', ok: '#3ccf8e', warn: '#f2b84b', bad: '#ff5c5c', accent: '#f2c14e' };
const signed = (g: number) => `${g > 0 ? '+' : g < 0 ? '-' : ''}${Math.abs(g).toFixed(2)}%`;
const short = (a: string) => a.slice(0, 6) + '...' + a.slice(-4);

function pill(text: string, color: string): Node {
  return h('div', { alignItems: 'center', gap: 10, padding: '10px 18px', borderRadius: 999, border: `2px solid ${color}`, color, fontSize: 24, fontWeight: 600 },
    h('div', { width: 12, height: 12, borderRadius: 6, background: color }), text);
}

export async function renderCheckCard(d: CheckData, breaker: BreakerView | null): Promise<Buffer> {
  const fonts = await init();
  const stock = d.verdict === 'PAIRED' ? d.paired ?? null : d.verdict === 'OFFICIAL' ? d : null;
  const g = gapPct(d);
  const big = g != null && Math.abs(g) >= 2;
  const tone = d.verdict === 'NOT_OFFICIAL' ? C.bad : d.verdict === 'UNAVAILABLE' ? C.warn : big ? C.warn : C.ok;

  let kicker: string;
  let title: string;
  let sub: string;
  if (d.verdict === 'PAIRED' && stock) {
    const t = d.launch?.symbol ? `$${d.launch.symbol}` : short(d.address);
    kicker = `${d.launch?.launchpad ? d.launch.launchpad + ' ' : ''}launch token check`;
    title = `${t} is paired with ${stock.symbol}`;
    sub = `Pair asset ${stock.symbol} (${stock.name ?? 'official tokenized stock'}) vs its real NAV`;
  } else if (d.verdict === 'OFFICIAL' && stock) {
    kicker = 'Official Coinbase tokenized stock';
    title = `${stock.symbol}${stock.name ? ' · ' + stock.name : ''}`;
    sub = 'Deepest Base DEX pool vs NAV';
  } else if (d.verdict === 'NOT_OFFICIAL') {
    kicker = 'Token check';
    title = 'Not an official tokenized stock';
    sub = `${short(d.address)} is not on the Coinbase list and not paired with one. Treat it as unverified.`;
  } else {
    kicker = 'Token check';
    title = 'Check unavailable right now';
    sub = 'Try again in a minute.';
  }

  const metric = stock
    ? h('div', { flexDirection: 'column', gap: 6 },
        h('div', { fontSize: 22, color: C.dim, textTransform: 'uppercase', letterSpacing: 2, fontWeight: 600 }, 'DEX vs NAV'),
        h('div', { fontSize: 112, fontWeight: 700, color: tone, lineHeight: 1, letterSpacing: -3 }, g == null ? 'n/a' : signed(g)),
        h('div', { fontSize: 24, color: C.faint }, stock.marketClosed ? 'US market closed: NAV is the last close' : 'US market open'))
    : null;

  const state = breaker?.state ?? null;
  const right = stock
    ? h('div', { flexDirection: 'column', gap: 16, alignItems: 'flex-end' },
        state ? pill(`Onchain breaker ${state}`, state === 'TRIPPED' ? C.bad : state === 'CLEAR' ? C.ok : C.dim) : null,
        breaker?.lastIncident?.peakGapPct != null
          ? h('div', { fontSize: 22, color: C.dim }, `Last depeg: peak ${breaker.lastIncident.peakGapPct.toFixed(2)}% on ${breaker.lastIncident.start.slice(0, 10)}`)
          : null)
    : null;

  const tree = h('div', { width: '100%', height: '100%', background: C.bg, padding: '48px 56px 52px', boxSizing: 'border-box', flexDirection: 'column', fontFamily: 'Inter', color: C.text, borderTop: `10px solid ${tone}` },
    h('div', { alignItems: 'center', justifyContent: 'space-between' },
      h('div', { alignItems: 'center', gap: 14 },
        { type: 'img', props: { src: LOGO, width: 52, height: 52 } },
        h('div', { fontSize: 32, fontWeight: 700, color: C.accent }, 'StockGuard')),
      h('div', { fontSize: 22, color: C.faint }, 'stockguard.dev')),
    h('div', { marginTop: 40, fontSize: 24, color: tone, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 2 }, kicker),
    h('div', { marginTop: 10, fontSize: title.length > 34 ? 54 : 64, fontWeight: 700, letterSpacing: -1.5, lineHeight: 1.1 }, title),
    h('div', { marginTop: 12, fontSize: 26, color: C.dim }, sub),
    h('div', { marginTop: 'auto', alignItems: 'flex-end', justifyContent: 'space-between' }, metric ?? h('div', {}), right ?? h('div', {})),
  );

  const svg = await satori(tree as never, { width: 1200, height: 630, fonts });
  return Buffer.from(new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } }).render().asPng());
}
