/**
 * Push a confirmed alert to every active Starter subscriber it concerns: a signed webhook and/or a message in
 * their own Telegram chat. Runs right after the public alert, before the on-chain report, so subscribers hear
 * first. Failures are logged and never block the poll loop.
 */
import { deliverWebhook, isActive, matchesSubscription, readSubscriptions, type AlertEvent, type BoardSnapshot } from '@stockguard/core';
import { sendTelegram } from './telegram.js';

const esc = (s: string) => s.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch] as string);

export async function notifySubscribers(e: AlertEvent, board: BoardSnapshot, opts: { botToken: string | null; appUrl: string | null; registry: string | null }) {
  let subs;
  try {
    subs = (await readSubscriptions()).filter((s) => isActive(s));
  } catch (err) {
    console.error('[subs] read failed:', err instanceof Error ? err.message : err);
    return;
  }
  if (subs.length === 0) return;
  const r = e.row;
  const gapPct = r.navUsd && r.dexUsd ? ((r.dexUsd - r.navUsd) / r.navUsd) * 100 : null;
  const app = (opts.appUrl ?? 'https://stockguard.dev').replace(/\/+$/, '');
  const base = {
    type: e.kind === 'DEPEG' ? 'depeg' : 'recovered',
    symbol: r.symbol,
    asset: r.address,
    navUsd: r.navUsd,
    dexUsd: r.dexUsd,
    gapPct,
    marketClosed: board.marketClosed,
    at: new Date().toISOString(),
    ...(e.kind === 'RECOVERED' ? { peakGapPct: e.peakBps / 100, durationMin: Math.round(e.durationMs / 60_000) } : {}),
    breaker: opts.registry ? { network: 'Base Sepolia', registry: opts.registry, call: 'isHealthy(address)' } : null,
    check: `${app}/api/c/${r.address}`,
  };

  await Promise.all(
    subs.map(async (s) => {
      const m = matchesSubscription(s, r.symbol);
      if (!m.stock && m.tokens.length === 0) return;
      const payload = { ...base, subscription: s.id, watchTokens: m.tokens.map((t) => ({ token: t.token, symbol: t.symbol })) };
      const jobs: Promise<unknown>[] = [];
      if (s.webhookUrl) {
        jobs.push(
          deliverWebhook(s.webhookUrl, s.webhookSecret, payload).then((res) => {
            if (!res.ok) console.warn(`[subs] webhook ${s.id} failed: ${res.status ?? res.error}`);
          }),
        );
      }
      if (s.telegramChatId && opts.botToken) {
        const g = gapPct == null ? '' : ` ${gapPct > 0 ? '+' : ''}${gapPct.toFixed(2)}% vs NAV`;
        const tokens = m.tokens.length ? `\nYour tokens paired with it: ${m.tokens.map((t) => esc(t.symbol ? '$' + t.symbol : t.token.slice(0, 8))).join(', ')}` : '';
        const head = e.kind === 'DEPEG' ? `🚨 <b>${esc(r.symbol)} depeg</b>${g}` : `✅ <b>${esc(r.symbol)} recovered</b>${g}`;
        jobs.push(sendTelegram({ token: opts.botToken, chatId: s.telegramChatId }, `${head}${board.marketClosed ? ' (US market closed)' : ''}${tokens}\n${base.check}`));
      }
      await Promise.all(jobs);
    }),
  );
}
