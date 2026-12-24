import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { apiUrl, fetchAgentInfo, fetchAsset, fetchBoard, fetchOnchain, fetchSentinel, checkAddress } from './lib/api';
import { attestConfig, publishAttestation, rowReportHash, toE8 } from './lib/attest';
import type { AssetDetail, Board, BoardRow, CheckResult, OnchainEvent, OnchainInfo, SentinelInfo } from './lib/types';

const TELEGRAM_URL = import.meta.env.VITE_TELEGRAM_URL || 'https://t.me/stockguard_live';
const X_URL = import.meta.env.VITE_X_URL || 'https://x.com/kailog_dev';
const GITHUB_URL = 'https://github.com/kailog-dev/stockguard';
const DEMO_URL = 'https://youtu.be/vCOzmeiQNus';
const DRILL_VIDEO_URL = 'https://youtu.be/FVRd9YFdoyE';
const WRITEUP_URL = 'https://github.com/kailog-dev/stockguard/blob/main/docs/SUBMISSION_REACTIVE.md';
const BLAZE_URL = 'https://blazephoenix.xyz/learn/stockguard-nav-reference/';
const REFRESH_MS = 30_000;
// Jensen's Cats, a Clanker v5 launch paired with NVDAc
const LAUNCH_SAMPLE = '0xCF8966bc1d72bbc7781Db7382737c675E952CCcc';
const FAKE_ADDRESS = '0x000000000000000000000000000000000000dEaD';
const REGISTRY = '0xfBF0411b0F2b99680982e3dC69a83B5EF1fb44c4';
const SENTINEL_V2 = '0x7e663F6E50EdDF4743228bCBDb621dB722f95C72';

// ------------------------------------------------------------------ formatting
const usd = (n: number | null) =>
  n === null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 6 : 2 })}`;
const compact = (n: number | null) =>
  n === null ? '—' : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`;
const pct = (bps: number | null) =>
  bps === null ? '—' : `${bps > 0 ? '+' : bps < 0 ? '−' : ''}${(Math.abs(bps) / 100).toFixed(2)}%`;
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};
const agoShort = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 172_800 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`;
};
const utcTime = (t: number) => new Date(t).toISOString().slice(11, 16) + ' UTC';
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sepoliaTx = (h: string) => `https://sepolia.basescan.org/tx/${h}`;
const sepoliaAddr = (a: string) => `https://sepolia.basescan.org/address/${a}`;
const lasnaTx = (h: string) => `https://lasna.reactscan.net/tx/${h}`;
const lasnaAddr = (a: string) => `https://lasna.reactscan.net/address/${a}`;
const baseAddr = (a: string) => `https://basescan.org/address/${a}`;

function premiumClass(bps: number | null) {
  if (bps === null) return 'text-muted';
  const a = Math.abs(bps);
  if (a >= 200) return 'text-down font-semibold';
  if (a >= 50) return 'text-warn';
  return 'text-up';
}

const FLAG_TEXT: Record<string, string> = {
  US_AFTER_HOURS_OR_WEEKEND: 'US market closed — the NAV is frozen while the DEX keeps trading, so gaps are more likely.',
  THIN_DEX_LIQUIDITY_UNDER_50K: 'Pool under $50k — a single trade can move the price.',
  DEX_LIQUIDITY_UNKNOWN: 'Pool liquidity unknown — no alerts until it is.',
  NAV_STALE_OVER_26H: 'NAV older than 26 hours — treat the comparison with care.',
  NAV_BASIS_UNVERIFIED: 'Token multiplier ≠ 1 (e.g. after a split or dividend) — NAV and DEX may use different units, so we do not alert.',
  ISSUER_FEATURES_PAUSED: 'The issuer has paused some token features.',
  MINOR_DEPEG_OVER_0_5PCT: 'DEX price is 0.5–2% away from NAV.',
  ELEVATED_DEPEG_OVER_2PCT: 'DEX price is 2–5% away from NAV.',
  SEVERE_DEPEG_OVER_5PCT: 'DEX price is more than 5% away from NAV.',
  NOT_IN_OFFICIAL_REGISTRY: 'Not in the official Coinbase list.',
};

/** Real events and drills, all on testnet, all with public transactions (see docs/SUBMISSION_REACTIVE.md). */
const INCIDENTS: {
  symbol: string;
  kind: 'REAL' | 'DRILL';
  headline: string;
  when: string;
  text: string;
  txs: { label: string; href: string; hash: string }[];
}[] = [
  {
    symbol: 'MSTRc',
    kind: 'REAL',
    headline: '+2.30% after the US close (peak +2.83%)',
    when: 'Nov 24 · 02:26 UTC · cleared after 27m',
    text: 'NAV frozen, DEX price drifted. Alert posted, Reactive tripped the breaker, auto-cleared at +0.79%.',
    txs: [
      { label: 'Report', href: sepoliaTx('0xd723b10399e1114dfcda40fe688762fcff9f7f2fa83b36b9f8c0008276ade882'), hash: '0xd723b10399e1114dfcda40fe688762fcff9f7f2fa83b36b9f8c0008276ade882' },
      { label: 'Reactive', href: lasnaTx('0x45ba993e7f5d4a661ba544d965a278e1fa66616137c9dca0f2c83601d9e3172b'), hash: '0x45ba993e7f5d4a661ba544d965a278e1fa66616137c9dca0f2c83601d9e3172b' },
      { label: 'Breaker', href: sepoliaTx('0xfa64547bc2969e8afb716523a4876f1de5151725891c7392358fef03fc68d424'), hash: '0xfa64547bc2969e8afb716523a4876f1de5151725891c7392358fef03fc68d424' },
    ],
  },
  {
    symbol: 'MSTRc',
    kind: 'REAL',
    headline: '+2.41% during the US session',
    when: 'Nov 23 · 17:43 UTC · cleared after 4m',
    text: 'DEX $87.26 vs NAV $85.20 in a $98.1k pool. Breaker tripped about 4 s after the report, auto-cleared at +0.83%.',
    txs: [
      { label: 'Report', href: sepoliaTx('0x0469e2ea5ab6cd7eb9a69da23f3bf1773cc626cdcc54ef89b9d9fa74de60f6fb'), hash: '0x0469e2ea5ab6cd7eb9a69da23f3bf1773cc626cdcc54ef89b9d9fa74de60f6fb' },
      { label: 'Reactive', href: lasnaTx('0xef62524eaa3bd45009f8de6c581425ee26567fe5eff61237a6bf83a920b5f732'), hash: '0xef62524eaa3bd45009f8de6c581425ee26567fe5eff61237a6bf83a920b5f732' },
      { label: 'Breaker', href: sepoliaTx('0xb56ac62ddf5ddf793b04caa221e645a9d613fe5bfcd5389124125d44922daae4'), hash: '0xb56ac62ddf5ddf793b04caa221e645a9d613fe5bfcd5389124125d44922daae4' },
    ],
  },
  {
    symbol: 'AAPLc + MSTRc',
    kind: 'DRILL',
    headline: 'Watchdog: our server went silent',
    when: 'Nov 28 · worker stopped on purpose',
    text: 'No reports for 3 Reactive Cron ticks. The sentinel tripped both breakers by itself and a vault deposit was refused.',
    txs: [
      { label: 'Watchdog', href: lasnaTx('0xb01d3695e14d60a951043a0bd8ff172248aeb6cbbac6574108327460d0f4ca80'), hash: '0xb01d3695e14d60a951043a0bd8ff172248aeb6cbbac6574108327460d0f4ca80' },
      { label: 'Breaker', href: sepoliaTx('0x76994a0521c95f120a565c4412989c2fcc55b012f4eba10994db3894246181b8'), hash: '0x76994a0521c95f120a565c4412989c2fcc55b012f4eba10994db3894246181b8' },
      { label: 'Vault refused', href: sepoliaTx('0xc587c201aa999526139ed89863e72724699b689fa1d980ad4c22ad6e43b02bee'), hash: '0xc587c201aa999526139ed89863e72724699b689fa1d980ad4c22ad6e43b02bee' },
    ],
  },
];

// ------------------------------------------------------------------ small components
function BrandMark({ size = 'h-9 w-9' }: { size?: string }) {
  return (
    <svg viewBox="0 0 40 40" className={`${size} shrink-0`} aria-hidden="true">
      <rect x="0.5" y="0.5" width="39" height="39" rx="9" fill="#0B0F17" stroke="#1F2937" />
      <g transform="translate(4 4) scale(0.2667)">
        <path d="M60 14 L94 26 V54 C94 77 79 93 60 102 C41 93 26 77 26 54 V26 Z" fill="none" stroke="#F5C451" strokeWidth={7} strokeLinejoin="round" />
        <path d="M14 60 H40 L47 47 L55 73 L64 40 L71 60 H106" fill="none" stroke="#F5C451" strokeWidth={7} strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="64" cy="30" r="5.5" fill="#F04438" />
      </g>
    </svg>
  );
}

function Panel({ children, className = '', id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={`rounded-xl border border-line bg-panel ${className}`}>
      {children}
    </section>
  );
}

function Chip({ children, tone = 'muted' }: { children: ReactNode; tone?: 'up' | 'down' | 'warn' | 'accent' | 'muted' }) {
  const cls = {
    up: 'border-up/30 bg-up/10 text-up',
    down: 'border-down/40 bg-down/10 text-down',
    warn: 'border-warn/40 bg-warn/10 text-warn',
    accent: 'border-accent/40 bg-accent/10 text-accent',
    muted: 'border-line bg-panel2 text-muted',
  }[tone];
  return <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 font-num text-[10px] font-semibold uppercase tracking-wide ${cls}`}>{children}</span>;
}

/** Shape + text, never color alone (colorblind-safe). */
function GradeBadge({ g, status }: { g: BoardRow['grade']; status?: BoardRow['status'] }) {
  if (!g) return <Chip>{status === 'NO_NAV' ? '– no NAV' : '– no pool'}</Chip>;
  if (g === 'A') return <Chip tone="up">✓ A</Chip>;
  if (g === 'B') return <Chip tone="warn">▲ B</Chip>;
  if (g === 'C') return <Chip tone="down">● C</Chip>;
  return <Chip tone="down">× Critical</Chip>;
}

function BreakerCell({ row }: { row: BoardRow }) {
  if (!row.onchain) return <span className="text-xs text-muted">—</span>;
  return row.onchain.breakerActive ? (
    <span title="StockGuardRegistry.isHealthy() = false on Base Sepolia">
      <Chip tone="down">× ON</Chip>
    </span>
  ) : (
    <span title="Registered in StockGuardRegistry on Base Sepolia; isHealthy() = true">
      <Chip tone="up">✓ off</Chip>
    </span>
  );
}

function Stat({ label, children, sub, tone }: { label: ReactNode; children: ReactNode; sub?: ReactNode; tone?: 'alert' }) {
  return (
    <div className={`rounded-lg border p-4 ${tone === 'alert' ? 'border-down/40 bg-down/5' : 'border-line bg-bg'}`}>
      <div className="flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wider text-muted">{label}</div>
      <div className="mt-1.5 text-2xl font-bold tnum">{children}</div>
      {sub && <div className="mt-1 text-xs text-muted">{sub}</div>}
    </div>
  );
}

function Sparkline({ points, closed }: { points: { t: number; premiumBps: number | null }[]; closed: boolean }) {
  const data = points.filter((p): p is { t: number; premiumBps: number } => p.premiumBps !== null);
  if (data.length < 2) return <div className="text-sm text-muted">Not enough history yet — it fills in as the worker runs.</div>;
  const W = 560, H = 140, P = 8;
  const t0 = data[0].t, t1 = data[data.length - 1].t;
  const max = Math.max(250, ...data.map((d) => Math.abs(d.premiumBps)));
  const x = (t: number) => P + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const y = (b: number) => H / 2 - (b / max) * (H / 2 - P);
  const path = data.map((d, i) => `${i ? 'L' : 'M'}${x(d.t).toFixed(1)},${y(d.premiumBps).toFixed(1)}`).join(' ');
  const last = data[data.length - 1];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Gap versus NAV over the last 24 hours">
      <line x1={P} x2={W - P} y1={H / 2} y2={H / 2} className="stroke-line" strokeDasharray="3 3" />
      {[200, -200].map((b) => (
        <line key={b} x1={P} x2={W - P} y1={y(b)} y2={y(b)} className="stroke-down/50" strokeDasharray="2 4" />
      ))}
      <path d={path} fill="none" className="stroke-accent" strokeWidth={2} />
      <circle cx={x(last.t)} cy={y(last.premiumBps)} r={3.5} className="fill-accent" />
      <text x={W - P} y={y(200) - 4} textAnchor="end" className="fill-muted text-[10px]">+2% alert line</text>
      <text x={W - P} y={y(-200) - 4} textAnchor="end" className="fill-muted text-[10px]">−2% alert line</text>
      <text x={P} y={H - 2} className="fill-muted text-[10px]">−24h</text>
      <text x={W - P} y={H - 2} textAnchor="end" className="fill-muted text-[10px]">now{closed ? ' · US market closed' : ''}</text>
    </svg>
  );
}

const EVENT_PILL: Record<OnchainEvent['kind'], [string, 'up' | 'down' | 'warn' | 'muted', string]> = {
  BREAKER_TRIPPED: ['× tripped', 'down', 'Circuit breaker tripped on Base Sepolia by the Reactive sentinel'],
  BREAKER_CLEARED: ['✓ cleared', 'up', 'Gap back under 1% — breaker cleared'],
  DRILL: ['drill', 'warn', 'Fire drill with a synthetic price (testnet)'],
  REPORT: ['report', 'muted', 'Confirmed market report written to the registry'],
  REGISTER: ['registered', 'muted', 'Asset registered in the registry'],
  HEARTBEAT: ['heartbeat', 'muted', 'Periodic market report'],
};

function EventItem({ e, withSymbol }: { e: OnchainEvent; withSymbol?: boolean }) {
  const [label, tone, title] = EVENT_PILL[e.kind];
  return (
    <li className="flex items-center justify-between gap-2 py-1.5">
      <span className="flex min-w-0 items-center gap-2" title={title}>
        {withSymbol && <span className="font-semibold">{e.symbol}</span>}
        <Chip tone={tone}>{label}</Chip>
        {typeof e.depegBps === 'number' && e.kind !== 'BREAKER_CLEARED' && <span className="tnum text-xs text-muted">{(e.depegBps / 100).toFixed(2)}%</span>}
      </span>
      <a className="shrink-0 whitespace-nowrap text-xs text-accent hover:underline tnum" href={sepoliaTx(e.txHash)} target="_blank" rel="noreferrer">
        {short(e.txHash)} · {agoShort(e.at)} ↗
      </a>
    </li>
  );
}

// ------------------------------------------------------------------ asset drawer
function AssetPanel({ symbol, board, onClose }: { symbol: string; board: Board; onClose: () => void }) {
  const [detail, setDetail] = useState<AssetDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [attest, setAttest] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setDetail(null);
    fetchAsset(symbol).then((d) => live && setDetail(d)).catch((e: Error) => live && setErr(e.message));
    return () => {
      live = false;
    };
  }, [symbol, board.generatedAt]);

  const row = detail?.row ?? board.rows.find((r) => r.symbol === symbol);
  if (!row) return null;

  async function onAttest() {
    if (!row || row.navUsd === null || row.dexUsd === null) return;
    setBusy(true);
    setAttest(null);
    try {
      const out = await publishAttestation({
        asset: row.address,
        navPriceE8: toE8(row.navUsd),
        dexPriceE8: toE8(row.dexUsd),
        reportHash: rowReportHash(row, board.generatedAt),
      });
      setAttest(out.simulated ? `Not sent: ${out.reason}` : `Recorded on ${attestConfig.chainName}: ${out.explorerUrl}`);
    } catch (e) {
      setAttest(e instanceof Error ? e.message : 'Transaction failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-30 flex justify-end bg-black/60" onClick={onClose}>
      <aside className="h-full w-full max-w-xl overflow-y-auto border-l border-line bg-panel p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-2xl font-bold">
              {row.symbol} <GradeBadge g={row.grade} />
            </div>
            <div className="text-sm text-muted">{row.name}</div>
          </div>
          <button className="btn-3d rounded-lg border border-line px-3 py-1 text-sm" onClick={onClose}>
            Close ×
          </button>
        </div>

        <div className="mt-5 grid grid-cols-3 gap-3">
          <Stat label="NAV" sub={row.navUpdatedAt ? `updated ${ago(Date.parse(row.navUpdatedAt))}` : undefined}>
            <span className="text-lg">{usd(row.navUsd)}</span>
          </Stat>
          <Stat label="Base DEX" sub={row.dexId ?? undefined}>
            <span className="text-lg">{usd(row.dexUsd)}</span>
          </Stat>
          <Stat label="Gap vs NAV">
            <span className={`text-lg ${premiumClass(row.premiumBps)}`}>{pct(row.premiumBps)}</span>
          </Stat>
        </div>

        <h3 className="mt-6 text-sm font-semibold text-muted">Last 24 hours</h3>
        <div className="mt-2 rounded-xl border border-line bg-bg p-3">
          {detail ? <Sparkline points={detail.history} closed={board.marketClosed} /> : <div className="text-sm text-muted">{err ?? 'Loading…'}</div>}
        </div>

        <h3 className="mt-6 text-sm font-semibold text-muted">What to watch</h3>
        <ul className="mt-2 space-y-2 text-sm">
          {row.flags.length === 0 && <li className="text-up">✓ No risk flags.</li>}
          {row.flags.map((f) => (
            <li key={f} className="rounded-lg bg-panel2 px-3 py-2">{FLAG_TEXT[f] ?? f}</li>
          ))}
          {!row.alertable && row.notAlertableReasons.length > 0 && (
            <li className="text-xs text-muted">No public alerts for this token right now: {row.notAlertableReasons.join('; ')}.</li>
          )}
        </ul>

        <h3 className="mt-6 text-sm font-semibold text-muted">Details</h3>
        <dl className="mt-2 grid grid-cols-2 gap-y-1.5 text-sm">
          <dt className="text-muted">Contract</dt>
          <dd><a className="text-accent hover:underline tnum" href={baseAddr(row.address)} target="_blank" rel="noreferrer">{short(row.address)} ↗</a></dd>
          <dt className="text-muted">Pool liquidity</dt><dd className="tnum">{compact(row.liquidityUsd)}</dd>
          <dt className="text-muted">24h DEX volume</dt><dd className="tnum">{compact(row.volume24hUsd)}</dd>
          <dt className="text-muted">Multiplier</dt><dd className="tnum">{row.multiplier ?? '—'}</dd>
          <dt className="text-muted">On-chain breaker (testnet)</dt>
          <dd>{row.onchain ? (row.onchain.breakerActive ? <span className="text-down">× tripped{row.onchain.triggeredAt ? ` ${ago(row.onchain.triggeredAt * 1000)}` : ''}</span> : <span className="text-up">✓ healthy</span>) : <span className="text-muted">not registered</span>}</dd>
          {row.pairUrl && (<><dt className="text-muted">Pool</dt><dd><a className="text-accent hover:underline" href={row.pairUrl} target="_blank" rel="noreferrer">DexScreener ↗</a></dd></>)}
        </dl>

        {detail && detail.onchain.length > 0 && (
          <>
            <h3 className="mt-6 text-sm font-semibold text-muted">On-chain log (Base Sepolia)</h3>
            <ul className="mt-2 divide-y divide-line text-sm">
              {detail.onchain.map((e) => (
                <EventItem key={e.txHash} e={e} />
              ))}
            </ul>
          </>
        )}

        <div className="mt-6 rounded-xl border border-line p-4">
          <div className="text-sm font-semibold">Record this check on-chain</div>
          <p className="mt-1 text-xs text-muted">
            Signs a StockGuardRegistry.publishAttestation() on {attestConfig.chainName} with your wallet. Record-only: it cannot change
            the official status or trip the breaker.
          </p>
          <button
            disabled={busy || row.navUsd === null || row.dexUsd === null}
            className="btn-3d mt-3 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-onfill disabled:opacity-40"
            onClick={onAttest}
          >
            {busy ? 'Waiting for wallet…' : 'Sign attestation'}
          </button>
          {attest && <p className="mt-2 break-all text-xs">{attest}</p>}
        </div>
        <p className="mt-6 text-xs text-muted">Market-integrity data only. Not trading or investment advice.</p>
      </aside>
    </div>
  );
}

// ------------------------------------------------------------------ watchdog card
function sentinelChip(s: SentinelInfo): [string, 'up' | 'down' | 'warn'] {
  if (s.status === 'DEBT') return ['× in debt', 'down'];
  if (s.ageSec > 30 * 60) return ['⌛ stale', 'warn'];
  if (s.status === 'LOW') return ['▲ low balance', 'warn'];
  return ['✓ live', 'up'];
}

function WatchdogCard({ s, rows, symbolOf }: { s: SentinelInfo | null; rows: BoardRow[]; symbolOf: (a: string) => string }) {
  const watched = rows.filter((r) => r.onchain);
  const w = s?.watchdog;
  const chip = s ? sentinelChip(s) : null;
  return (
    <Panel className="p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Circuit breaker &amp; watchdog</h2>
        <Chip>Testnet</Chip>
      </div>
      {s ? (
        <div className="mt-4 rounded-lg border border-line bg-bg p-4">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">Reactive sentinel v2</span>
            {chip && <Chip tone={chip[1]}>{chip[0]}</Chip>}
          </div>
          <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
            <div title={w ? `Reactive Cron ticks since the last report. At ${w.maxSilentTicks} the sentinel trips every watched breaker by itself.` : undefined}>
              <dt className="text-[10px] uppercase tracking-wider text-muted">Quiet ticks</dt>
              <dd className={`mt-0.5 font-bold tnum ${w && w.silentTicks >= w.maxSilentTicks - 1 ? 'text-warn' : ''}`}>
                {w ? `${w.silentTicks} / ${w.maxSilentTicks}` : '—'}
                {w?.silenceFired ? ' · fired' : ''}
              </dd>
            </div>
            <div>
              <dt className="text-[10px] uppercase tracking-wider text-muted">Fuel</dt>
              <dd className="mt-0.5 font-bold tnum">{s.balance.toFixed(2)} lREACT</dd>
            </div>
            <div>
              <dt className="text-[10px] uppercase tracking-wider text-muted">Runway</dt>
              <dd className="mt-0.5 font-bold tnum">{s.daysLeft !== null ? `~${s.daysLeft.toFixed(1)} days` : 'measuring…'}</dd>
            </div>
          </dl>
          <div className="mt-3 flex justify-between text-[11px] text-muted tnum">
            <span>{s.burnPerDay !== null ? `Burn ~${s.burnPerDay.toFixed(1)} lREACT/day` : 'Burn: measuring'}</span>
            <span>Debt: {s.debt.toFixed(2)}</span>
          </div>
          {w && (
            <p className="mt-3 border-t border-line pt-3 text-xs text-muted">
              Watching {w.watched.map(symbolOf).join(', ')} · {w.cron}. If our server stops reporting, Reactive trips the breaker on its own (fail closed).
            </p>
          )}
        </div>
      ) : (
        <p className="mt-4 text-sm text-muted">Sentinel status loading…</p>
      )}
      {watched.length > 0 && (
        <ul className="mt-4 space-y-2">
          {watched.map((r) => (
            <li key={r.address} className={`flex items-center justify-between rounded-lg border px-3 py-2 text-sm ${r.onchain?.breakerActive ? 'border-down/40 bg-down/5' : 'border-line'}`}>
              <span className="font-semibold">{r.symbol}</span>
              <span className="flex items-center gap-2 text-xs text-muted">
                {r.onchain?.breakerActive && r.onchain.triggeredAt ? `since ${ago(r.onchain.triggeredAt * 1000)}` : 'isHealthy() = true'}
                <BreakerCell row={r} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ token checker
const CHECK_TONE = {
  ok: { box: 'border-up/30 bg-up/10', text: 'text-up' },
  warn: { box: 'border-warn/40 bg-warn/10', text: 'text-warn' },
  bad: { box: 'border-down/40 bg-down/10', text: 'text-down' },
} as const;

function Checker({ samples, onOpen }: { samples: { label: string; address: string }[]; onOpen: (symbol: string) => void }) {
  const [addr, setAddr] = useState('');
  const [res, setRes] = useState<CheckResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
  async function go(target = addr) {
    setBusy(true);
    setErr(null);
    setRes(null);
    try {
      setRes(await checkAddress(target.trim()));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Check failed');
    } finally {
      setBusy(false);
    }
  }
  const tone = !res ? null : CHECK_TONE[res.verdict === 'NOT_OFFICIAL' ? 'bad' : res.verdict === 'UNAVAILABLE' || Math.abs(res.gapPct ?? 0) >= 2 ? 'warn' : 'ok'];
  const stock = res?.verdict === 'PAIRED' ? res.paired?.symbol : res?.verdict === 'OFFICIAL' ? res.symbol : null;
  const grade = res?.verdict === 'PAIRED' ? res.paired?.grade : res?.grade;
  return (
    <Panel className="p-5 md:p-6" id="sec-check">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Check a stock token or a launch token</h2>
        <Chip tone="accent">Clanker launches: pair read onchain</Chip>
      </div>
      <p className="mt-1 text-sm text-muted">
        Paste any Base address. Stock token: is it official, and is it trading at its real price? Launch token paired with a stock: which
        stock, its gap vs NAV, and its breaker state.
      </p>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !busy) go();
        }}
      >
        <input
          value={addr}
          onChange={(e) => setAddr(e.target.value)}
          placeholder="0x… stock token or launch token"
          aria-label="Token address on Base"
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 py-2 font-num text-sm outline-none focus:border-accent"
        />
        <button type="submit" disabled={busy || !valid} className="btn-3d rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-onfill disabled:opacity-40">
          {busy ? 'Checking…' : 'Check'}
        </button>
      </form>
      {samples.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted">Try:</span>
          {samples.map((s) => (
            <button
              key={s.address}
              disabled={busy}
              onClick={() => {
                setAddr(s.address);
                go(s.address);
              }}
              className="rounded-full border border-line bg-bg px-2.5 py-1 font-num hover:border-accent disabled:opacity-40"
            >
              {s.label}
            </button>
          ))}
        </div>
      )}
      {err && <p className="mt-3 text-sm text-down">{err}</p>}
      {res && tone && (
        <div className={`open-in mt-3 rounded-lg border p-4 text-sm ${tone.box}`} aria-live="polite">
          <b className={`block break-words text-base ${tone.text}`}>{res.headline}</b>
          <p className="mt-1 break-words text-muted">{res.detail}</p>
          {stock && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {res.launch?.launchpad && <Chip tone="accent">{res.launch.launchpad}</Chip>}
              {grade && <Chip>{stock} grade {grade}</Chip>}
              {res.breaker && (
                <a href={res.breaker.registryUrl} target="_blank" rel="noreferrer">
                  <Chip tone={res.breaker.state === 'CLEAR' ? 'up' : res.breaker.state === 'TRIPPED' ? 'down' : 'muted'}>
                    {stock} breaker {res.breaker.state.replace('_', ' ')} · testnet
                  </Chip>
                </a>
              )}
              {res.launch && (
                <span className="text-xs text-muted tnum">
                  {res.launch.pairSource === 'onchain'
                    ? 'Pool not indexed yet: pair read onchain'
                    : `Pool liquidity ${compact(res.launch.liquidityUsd)} · 24h volume ${compact(res.launch.volume24hUsd)}`}
                </span>
              )}
            </div>
          )}
          {res.verdict === 'PAIRED' && <p className="mt-2 text-xs text-muted">StockGuard checks the stock this token trades against, not the token itself.</p>}
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold">
            {stock && (
              <button onClick={() => onOpen(stock)} className="text-accent hover:underline">
                Open {stock} chart →
              </button>
            )}
            <a href={`/api/c/${res.address}`} target="_blank" rel="noreferrer" className="text-accent hover:underline">
              Share this check (link shows the verdict on X / Telegram) →
            </a>
          </div>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ main
export default function App() {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onchain, setOnchain] = useState<OnchainInfo | null>(null);
  const [sentinel, setSentinel] = useState<SentinelInfo | null>(null);
  const [agent, setAgent] = useState<{ status: string; payment: { network: string; price: string } | null } | null>(null);
  const [open, setOpen] = useState<string | null>(() => decodeURIComponent(window.location.hash.slice(1)) || null);
  const [query, setQuery] = useState('');
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [quotedOnly, setQuotedOnly] = useState(true);
  const [copied, setCopied] = useState(false);
  const [, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      setBoard(await fetchBoard());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'API unreachable');
    }
    fetchOnchain().then(setOnchain).catch(() => undefined);
    fetchSentinel().then(setSentinel).catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
    fetchAgentInfo().then(setAgent).catch(() => undefined);
    const t = setInterval(load, REFRESH_MS);
    const c = setInterval(() => setTick((n) => n + 1), 10_000); // keep "updated Xs ago" honest
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [load]);

  useEffect(() => {
    const onHash = () => {
      const h = decodeURIComponent(window.location.hash.slice(1));
      setOpen(h && !h.startsWith('sec-') ? h : null);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const select = (s: string | null) => {
    window.location.hash = s ? encodeURIComponent(s) : '';
    setOpen(s);
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (board?.rows ?? []).filter(
      (r) =>
        (!q || r.symbol.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) &&
        (!quotedOnly || r.status === 'OK') &&
        (!onlyFlagged || Math.abs(r.premiumBps ?? 0) >= 50),
    ).sort((a, b) => {
      const ka = a.status === 'OK' ? 0 : 1, kb = b.status === 'OK' ? 0 : 1;
      if (ka !== kb) return ka - kb;
      if (ka === 0) return Math.abs(b.premiumBps ?? 0) - Math.abs(a.premiumBps ?? 0) || a.symbol.localeCompare(b.symbol);
      return a.symbol.localeCompare(b.symbol);
    });
  }, [board, query, onlyFlagged, quotedOnly]);

  const breakerEvents = (onchain?.events ?? [])
    .filter((e) => e.kind === 'BREAKER_TRIPPED' || e.kind === 'BREAKER_CLEARED' || e.kind === 'DRILL' || e.kind === 'REPORT')
    .slice(0, 6);
  const worst = board?.summary.worst;
  const worstRow = worst ? board?.rows.find((r) => r.symbol === worst.symbol) : undefined;
  const symbolOf = (a: string) => board?.rows.find((r) => r.address.toLowerCase() === a.toLowerCase())?.symbol ?? short(a);
  const registry = onchain?.registry ?? REGISTRY;
  const sentinelAddr = sentinel?.address ?? onchain?.sentinel ?? SENTINEL_V2;

  const samples = useMemo(() => {
    const pick = ['MSTRc', 'AAPLc']
      .map((s) => board?.rows.find((r) => r.symbol === s))
      .filter((r): r is BoardRow => Boolean(r))
      .map((r) => ({ label: r.symbol, address: r.address as string }));
    return [{ label: '$JC (Clanker × NVDAc)', address: LAUNCH_SAMPLE }, ...pick, { label: '0x…dEaD (fake)', address: FAKE_ADDRESS }];
  }, [board]);

  const curlText = `curl -i ${apiUrl('/api/agent/risk?symbol=AAPLc')}
# → 402 Payment Required with x402 payment requirements;
#   pay with any x402 client (e.g. @x402/fetch) and retry.`;
  async function copyCurl() {
    try {
      await navigator.clipboard.writeText(curlText.split('\n')[0]);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the text is still selectable */
    }
  }

  const liveTone = !board ? 'muted' : board.stale ? 'warn' : 'up';

  return (
    <div className="min-h-screen">
      {/* ---------------------------------------------------------- header */}
      <header className="sticky top-0 z-20 border-b border-line bg-bg/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-8">
          <div className="flex items-center gap-3">
            <BrandMark />
            <div>
              <div className="flex items-center gap-2">
                <span className="text-lg font-bold tracking-tight">StockGuard</span>
                <span className="hidden rounded border border-line bg-panel px-1.5 py-0.5 font-num text-[10px] text-muted sm:inline">Built on Base</span>
              </div>
              <p className="hidden text-xs text-muted sm:block">Read-only NAV vs DEX market-integrity monitor</p>
            </div>
          </div>
          <div className="order-3 flex w-full flex-wrap items-center gap-2 md:order-none md:w-auto">
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${liveTone === 'up' ? 'border-up/30 bg-up/10 text-up' : liveTone === 'warn' ? 'border-warn/40 bg-warn/10 text-warn' : 'border-line text-muted'}`}>
              <span className={`hb-dot h-2 w-2 rounded-full ${liveTone === 'up' ? 'bg-up' : liveTone === 'warn' ? 'bg-warn' : 'bg-muted'}`} />
              <span className="tnum">{!board ? 'connecting' : board.stale ? 'data delayed' : 'LIVE · 1m refresh'}</span>
            </span>
            {board && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1 text-xs">
                <span className={board.marketClosed ? 'text-warn' : 'text-up'}>{board.marketClosed ? '▲' : '●'}</span>
                US market {board.marketClosed ? 'closed' : 'open'}
              </span>
            )}
            {board && <span className="hidden rounded-full border border-line bg-panel px-3 py-1 text-xs text-muted tnum lg:inline">Updated {ago(board.generatedAt)} · {utcTime(board.generatedAt)}</span>}
          </div>
          <nav className="flex items-center gap-2">
            <a href="/usage/" className="hidden rounded-lg border border-line bg-panel px-3 py-2 text-xs font-medium text-muted hover:text-txt md:inline-block">Usage</a>
            <a href="/developers/" className="hidden rounded-lg border border-line bg-panel px-3 py-2 text-xs font-medium text-muted hover:text-txt sm:inline-block">API &amp; Docs</a>
            <a href="/pricing/" className="rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-xs font-semibold text-accent hover:bg-accent/20">Alerts · Pricing</a>
            <a href={TELEGRAM_URL} target="_blank" rel="noreferrer" className="rounded-lg border border-line bg-panel px-3 py-2 text-xs font-medium hover:border-accent/60">Alerts</a>
            <a href={DEMO_URL} target="_blank" rel="noreferrer" className="btn-3d inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-onfill">
              <svg className="h-3 w-3 fill-current" viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4" /></svg>
              Watch demo (2:51)
            </a>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-[1360px] space-y-6 px-4 py-6 md:px-8">
        {error && (
          <div className="rounded-xl border border-warn/40 bg-warn/10 p-4 text-sm">
            ▲ {error}
            <div className="mt-1 text-xs text-muted">Running locally? Start everything with <code>npm run dev</code>.</div>
          </div>
        )}

        {/* ------------------------------------------------------ hero */}
        <Panel className="p-5 md:p-6">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-5">
            <div className="max-w-3xl">
              <div className="mb-2 text-xs font-semibold tracking-wider text-accent">TOKENIZED STOCK INTEGRITY · BASE</div>
              <h1 className="text-2xl font-bold tracking-tight md:text-3xl">Is your tokenized stock trading at its real price?</h1>
              <p className="mt-2 text-sm text-muted">
                Every minute StockGuard compares the NAV of Coinbase tokenized stocks with their deepest Base DEX pool. A gap of 2% or more,
                confirmed twice, posts a Telegram alert and trips an on-chain circuit breaker through Reactive Network (testnet).
              </p>
            </div>
            <Chip>Read-only · no trading</Chip>
          </div>
          <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Coverage on Base" sub={board ? <><b className="text-txt tnum">{board.summary.quoted}</b> with NAV + a live DEX price</> : undefined}>
              {board ? board.summary.total : '—'} <span className="text-sm font-normal text-muted">listed</span>
            </Stat>
            <Stat
              label={<><span>Widest gap now</span>{worstRow && <GradeBadge g={worstRow.grade} />}</>}
              sub={worst ? <><b className="text-txt">{worst.symbol}</b>{worstRow ? ` · DEX ${usd(worstRow.dexUsd)} vs NAV ${usd(worstRow.navUsd)}` : ''}</> : 'no quotes yet'}
              tone={worst && Math.abs(worst.premiumBps) >= 200 ? 'alert' : undefined}
            >
              <span className={premiumClass(worst?.premiumBps ?? null)}>{worst ? pct(worst.premiumBps) : '—'}</span>
            </Stat>
            <Stat label="Alert & breaker rule" sub="confirmed on 2 checks · clears under 1%">±2.00%</Stat>
            <Stat label={<><span>Reactive loop</span><Chip>testnet</Chip></>} sub="median, report → breaker · no keeper bot">
              ~2 s
            </Stat>
          </div>
          {board?.marketClosed && (
            <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-4 py-2.5 text-xs">
              <Chip tone="warn">▲ US market closed</Chip>
              <span>The NAV holds the last official close while DEX pools keep trading. Alerts still fire, flagged as after-hours — this is when gaps open most.</span>
            </div>
          )}
        </Panel>

        {/* ------------------------------------------------------ token check */}
        <Checker samples={samples} onOpen={(s) => select(s)} />

        {/* ------------------------------------------------------ live board */}
        {board && (
          <Panel id="sec-board">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line p-4">
              <div>
                <h2 className="text-lg font-semibold">NAV vs DEX — live board</h2>
                <p className="text-xs text-muted tnum">{board.summary.total} listed · {board.summary.quoted} comparable (NAV + DEX) · click a row for the 24h chart</p>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <label className="flex items-center gap-1.5 text-muted">
                  <input type="checkbox" className="accent-[#F5C451]" checked={quotedOnly} onChange={(e) => setQuotedOnly(e.target.checked)} /> comparable only
                </label>
                <label className="flex items-center gap-1.5 text-muted">
                  <input type="checkbox" className="accent-[#F5C451]" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} /> gaps ≥ 0.5%
                </label>
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" className="w-32 rounded-lg border border-line bg-bg px-3 py-1 outline-none focus:border-accent" />
              </div>
            </div>

            {/* desktop table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <thead className="text-left text-[11px] uppercase tracking-wider text-muted">
                  <tr>
                    <th className="px-4 py-2.5">Asset</th>
                    <th className="px-4 py-2.5 text-right">NAV</th>
                    <th className="px-4 py-2.5 text-right">DEX</th>
                    <th className="px-4 py-2.5 text-right">Gap</th>
                    <th className="px-4 py-2.5">Grade</th>
                    <th className="px-4 py-2.5 text-right">Liquidity</th>
                    <th className="px-4 py-2.5">Breaker</th>
                    <th className="px-4 py-2.5">Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.address} className="cursor-pointer border-t border-line hover:bg-panel2" onClick={() => select(r.symbol)}>
                      <td className="px-4 py-2.5"><div className="font-semibold">{r.symbol}</div><div className="text-xs text-muted">{r.name}</div></td>
                      <td className="px-4 py-2.5 text-right tnum">{usd(r.navUsd)}</td>
                      <td className="px-4 py-2.5 text-right tnum">{usd(r.dexUsd)}</td>
                      <td className={`px-4 py-2.5 text-right tnum ${premiumClass(r.premiumBps)}`}>{pct(r.premiumBps)}</td>
                      <td className="px-4 py-2.5"><GradeBadge g={r.grade} status={r.status} /></td>
                      <td className="px-4 py-2.5 text-right tnum">{compact(r.liquidityUsd)}</td>
                      <td className="px-4 py-2.5"><BreakerCell row={r} /></td>
                      <td className="px-4 py-2.5 text-xs text-muted">
                        {r.status === 'NO_DEX_QUOTE' ? 'no Base pool' : r.status === 'NO_NAV' ? 'no NAV' : r.flags.includes('THIN_DEX_LIQUIDITY_UNDER_50K') ? 'thin pool' : r.flags.includes('NAV_BASIS_UNVERIFIED') ? 'multiplier ≠ 1' : [r.dexId, board.marketClosed ? 'after-hours' : null].filter(Boolean).join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* mobile cards */}
            <ul className="divide-y divide-line md:hidden">
              {rows.map((r) => (
                <li key={r.address}>
                  <button className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left" onClick={() => select(r.symbol)}>
                    <span>
                      <span className="block font-semibold">{r.symbol}</span>
                      <span className="block text-xs text-muted tnum">{usd(r.dexUsd)} vs {usd(r.navUsd)} · {compact(r.liquidityUsd)}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className={`text-sm tnum ${premiumClass(r.premiumBps)}`}>{pct(r.premiumBps)}</span>
                      <GradeBadge g={r.grade} status={r.status} />
                      {r.onchain?.breakerActive && <Chip tone="down">× breaker</Chip>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            {rows.length === 0 && (
              <div className="px-4 py-8 text-center text-sm text-muted">
                {board.summary.total === 0 ? (
                  `Official list unavailable: ${board.sources.registry.error ?? 'no data'}`
                ) : onlyFlagged && !query.trim() ? (
                  <>
                    ✓ All {board.summary.quoted} quoted pools are within ±0.5% of NAV right now.
                    <button onClick={() => setOnlyFlagged(false)} className="ml-2 font-semibold text-accent underline">Show all</button>
                  </>
                ) : quotedOnly ? (
                  <>
                    No comparable token matches.
                    <button onClick={() => setQuotedOnly(false)} className="ml-2 font-semibold text-accent underline">Search all {board.summary.total} tokens</button>
                  </>
                ) : (
                  'No matches.'
                )}
              </div>
            )}
            <div className="flex flex-wrap justify-between gap-2 border-t border-line px-4 py-2.5 text-xs text-muted">
              <span>NAV: Coinbase Tokenized Stocks API (frozen outside US market hours) · DEX: deepest Base pool via DexScreener{board.sources.dex.errors.length > 0 && ` · DEX source errors: ${board.sources.dex.errors.length}`}</span>
              <span>Market-integrity data only. Not trading or investment advice.</span>
            </div>
          </Panel>
        )}

        {/* ------------------------------------------------------ how it works + watchdog */}
        <div className="grid gap-6 lg:grid-cols-5 [&>*]:min-w-0">
          <Panel className="p-5 lg:col-span-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold">How the circuit breaker works</h2>
              <Chip tone="accent">~2 s · testnet</Chip>
            </div>
            <p className="mt-1 text-sm text-muted">No keeper bot. A Reactive contract reacts to our report on Base and calls the breaker back on its own.</p>
            <ol className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {[
                ['1. Detect', 'NAV vs DEX every 60 s. A ≥ 2% gap must hold on 2 checks in a row.'],
                ['2. Report', 'The confirmed gap is written to StockGuardRegistry on Base Sepolia.'],
                ['3. React', 'StockGuardSentinelV2 on Reactive Lasna sees the event and requests a callback.'],
                ['4. Breaker on', 'isHealthy(asset) turns false. Contracts that check it pause deposits and swaps.'],
              ].map(([t, d], i) => (
                <li key={t} className={`rounded-lg border p-3.5 ${i === 3 ? 'border-down/40 bg-down/5' : 'border-line bg-bg'}`}>
                  <div className={`font-num text-xs font-bold ${i === 3 ? 'text-down' : 'text-accent'}`}>{t}</div>
                  <p className="mt-1.5 text-xs text-muted">{d}</p>
                </li>
              ))}
            </ol>
            <div className="mt-4 rounded-lg border border-line bg-bg p-3.5 text-xs text-muted">
              <b className="text-txt">And if our server dies:</b> the sentinel also counts Reactive Cron ticks. After 3 quiet ticks with no report it
              trips every watched breaker by itself (fail closed).{' '}
              <a className="text-accent hover:underline" href={DRILL_VIDEO_URL} target="_blank" rel="noreferrer">Watch the drill (1:03) ↗</a>
            </div>
            <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-3 text-xs">
              <span className="text-muted">Sourcify-verified:</span>
              <a className="text-accent hover:underline tnum" href={sepoliaAddr(registry)} target="_blank" rel="noreferrer">Registry {short(registry)} ↗</a>
              <a className="text-accent hover:underline tnum" href={lasnaAddr(sentinelAddr)} target="_blank" rel="noreferrer">Sentinel v2 {short(sentinelAddr)} ↗</a>
              <a className="text-accent hover:underline" href={WRITEUP_URL} target="_blank" rel="noreferrer">Every tx, measured ↗</a>
            </div>
          </Panel>

          <div className="lg:col-span-2">
            <WatchdogCard s={sentinel} rows={board?.rows ?? []} symbolOf={symbolOf} />
          </div>
        </div>

        {/* ------------------------------------------------------ incidents */}
        <Panel className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-lg font-semibold">Caught live, with on-chain proof</h2>
              <p className="mt-1 text-sm text-muted">Real market events are kept apart from drills. Every step has a public transaction (testnet breaker).</p>
            </div>
            <a href={TELEGRAM_URL} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">All alerts on Telegram ↗</a>
          </div>
          <div className="mt-4 grid gap-3 md:grid-cols-3">
            {INCIDENTS.map((inc) => (
              <article key={inc.when} className={`rounded-lg border p-4 ${inc.kind === 'REAL' ? 'border-line bg-bg' : 'border-warn/30 bg-warn/5'}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{inc.symbol}</span>
                  {inc.kind === 'REAL' ? <Chip tone="up">✓ real · recovered</Chip> : <Chip tone="warn">▲ drill</Chip>}
                </div>
                <div className="mt-2 text-sm font-semibold">{inc.headline}</div>
                <div className="mt-0.5 text-xs text-muted tnum">{inc.when}</div>
                <p className="mt-2 text-xs text-muted">{inc.text}</p>
                <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                  {inc.txs.map((t) => (
                    <a key={t.hash} className="text-accent hover:underline tnum" href={t.href} target="_blank" rel="noreferrer">
                      {t.label} {short(t.hash)} ↗
                    </a>
                  ))}
                </div>
              </article>
            ))}
          </div>
          {breakerEvents.length > 0 && (
            <details className="mt-4 rounded-lg border border-line bg-bg px-4 py-2 text-sm">
              <summary className="cursor-pointer text-xs text-muted">Latest on-chain activity (Base Sepolia)</summary>
              <ul className="mt-2 divide-y divide-line">
                {breakerEvents.map((e) => (
                  <EventItem key={e.txHash} e={e} withSymbol />
                ))}
              </ul>
            </details>
          )}
        </Panel>

        {/* ------------------------------------------------------ API */}
        <div>
          <Panel className="p-5" id="sec-api">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold">For developers &amp; agents</h2>
              {agent?.payment ? (
                <Chip tone="up">✓ x402 live · {agent.payment.price} · {agent.payment.network === 'eip155:84532' ? 'Base Sepolia' : agent.payment.network === 'eip155:8453' ? 'Base' : agent.payment.network}</Chip>
              ) : (
                <Chip>{agent ? agent.status : '…'}</Chip>
              )}
            </div>
            <p className="mt-1 text-sm text-muted">
              A pre-trade check for routers, lending protocols and agents. Free JSON API (120 requests/min), or pay per call in USDC with x402 — no key, no account.
            </p>
            <div className="relative mt-3">
              <pre className="overflow-x-auto rounded-lg border border-line bg-bg p-3 pr-20 font-num text-xs">{curlText}</pre>
              <button onClick={copyCurl} className="btn-3d absolute right-2 top-2 rounded-md border border-line bg-panel px-2 py-1 text-xs">
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
              <a href="/developers/" className="font-semibold text-accent hover:underline">Read the developer docs →</a>
              <a href="/pricing/" className="text-xs text-muted hover:text-accent">Get depeg alerts pushed to your app: signed webhooks &amp; Telegram, $99/mo →</a>
            </div>
          </Panel>
        </div>

        {/* ------------------------------------------------------ integrations */}
        <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
          <div>
            <h2 className="text-sm font-semibold uppercase tracking-wider text-muted">Using StockGuard data</h2>
            <p className="mt-1 text-sm">
              <a className="font-semibold hover:text-accent" href={BLAZE_URL} target="_blank" rel="noreferrer">BlazePhoenix ↗</a>
              <span className="text-muted"> — independent DEX aggregator, adding the NAV gap as an optional warning next to its quotes.</span>
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Chip tone="warn">▲ integration in progress</Chip>
            <a href={TELEGRAM_URL} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">Building on tokenized stocks? Get in touch</a>
          </div>
        </Panel>
      </main>

      {/* ---------------------------------------------------------- footer */}
      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-start justify-between gap-6 px-4 py-8 text-xs text-muted md:px-8">
          <div className="max-w-xl space-y-2">
            <div className="flex items-center gap-2 text-txt">
              <BrandMark size="h-6 w-6" />
              <span className="font-semibold">StockGuard</span>
            </div>
            <p>{board?.disclaimer ?? 'Market-integrity data only. Not trading or investment advice. Coinbase tokenized stocks are not offered to US persons.'}</p>
            <p>StockGuard does not trade, route orders or hold funds. The on-chain breaker runs on Base Sepolia and Reactive Lasna (testnet). Open source (MIT).</p>
          </div>
          <nav className="grid grid-cols-2 gap-x-8 gap-y-1.5">
            <a className="hover:text-txt" href={GITHUB_URL} target="_blank" rel="noreferrer">GitHub</a>
            <a className="hover:text-txt" href={DEMO_URL} target="_blank" rel="noreferrer">Demo video (2:51)</a>
            <a className="hover:text-txt" href={X_URL} target="_blank" rel="noreferrer">X @kailog_dev</a>
            <a className="hover:text-txt" href={DRILL_VIDEO_URL} target="_blank" rel="noreferrer">Watchdog drill (1:03)</a>
            <a className="hover:text-txt" href={TELEGRAM_URL} target="_blank" rel="noreferrer">Telegram alerts</a>
            <a className="hover:text-txt" href="/developers/">Developer docs</a>
            <a className="hover:text-txt" href="/xl/">X Layer pools</a>
            <a className="hover:text-txt" href="/usage/">Live usage</a>
          </nav>
        </div>
      </footer>

      {open && board && board.rows.some((r) => r.symbol === open) && <AssetPanel symbol={open} board={board} onClose={() => select(null)} />}
    </div>
  );
}
