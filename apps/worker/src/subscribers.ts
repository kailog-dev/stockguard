/**
 * Paying (and design-partner) subscribers.
 *
 * notifySubscribers: push a confirmed alert to every active subscription it concerns, as a signed webhook and/or
 * a message in their own Telegram chat, BEFORE the public channel. Every attempt is written to the delivery log
 * (.data/deliveries.jsonl) so the subscriber can see on /pricing what StockGuard actually did for them.
 *
 * remindExpiring: once a subscription has 3 days left, tell the owner (ops chat) and the subscriber (their chat),
 * once per subscription period. That message, with their delivery count in it, is the renewal moment.
 * Failures are logged and never block the poll loop.
 */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  appendDelivery,
  dataDir,
  deliverWebhook,
  isActive,
  matchesSubscription,
  readDeliveries,
  readSubscriptions,
  type AlertEvent,
  type BoardSnapshot,
  type DeliveryRecord,
} from '@stockguard/core';
import { sendTelegram } from './telegram.js';

const esc = (s: string) => s.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch] as string);
const DAY_MS = 86_400_000;

async function log(r: DeliveryRecord) {
  try {
    await appendDelivery(r);
  } catch (err) {
    console.error('[subs] delivery log write failed:', err instanceof Error ? err.message : err);
  }
}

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
  const type = e.kind === 'DEPEG' ? 'depeg' : 'recovered';
  const base = {
    type,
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
          (async () => {
            const t0 = Date.now();
            const res = await deliverWebhook(s.webhookUrl!, s.webhookSecret, payload);
            if (!res.ok) console.warn(`[subs] webhook ${s.id} failed: ${res.status ?? res.error}`);
            await log({ sub: s.id, at: t0, type, symbol: r.symbol, gapPct, channel: 'webhook', ok: res.ok, status: res.status ?? res.error, ms: Date.now() - t0 });
          })(),
        );
      }
      if (s.telegramChatId && opts.botToken) {
        const g = gapPct == null ? '' : ` ${gapPct > 0 ? '+' : ''}${gapPct.toFixed(2)}% vs NAV`;
        const tokens = m.tokens.length ? `\nYour tokens paired with it: ${m.tokens.map((t) => esc(t.symbol ? '$' + t.symbol : t.token.slice(0, 8))).join(', ')}` : '';
        const head = e.kind === 'DEPEG' ? `🚨 <b>${esc(r.symbol)} depeg</b>${g}` : `✅ <b>${esc(r.symbol)} recovered</b>${g}`;
        jobs.push(
          (async () => {
            const t0 = Date.now();
            const ok = await sendTelegram({ token: opts.botToken!, chatId: s.telegramChatId! }, `${head}${board.marketClosed ? ' (US market closed)' : ''}${tokens}\n${base.check}`);
            await log({ sub: s.id, at: t0, type, symbol: r.symbol, gapPct, channel: 'telegram', ok, status: ok ? 'sent' : 'failed', ms: Date.now() - t0 });
          })(),
        );
      }
      await Promise.all(jobs);
    }),
  );
}

// ---- renewal reminders ---------------------------------------------------------------------------
const noticeFile = () => path.join(dataDir(), 'expiry-notices.json');

async function readNotices(): Promise<Record<string, number>> {
  try {
    return JSON.parse(await readFile(noticeFile(), 'utf8')) as Record<string, number>;
  } catch {
    return {};
  }
}
async function writeNotices(n: Record<string, number>) {
  await mkdir(dataDir(), { recursive: true });
  const tmp = `${noticeFile()}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(n));
  await rename(tmp, noticeFile());
}

export async function remindExpiring(opts: { botToken: string | null; opsChatId: string | null; appUrl: string | null }) {
  try {
    const now = Date.now();
    const subs = (await readSubscriptions()).filter((s) => isActive(s, now) && s.expiresAt - now <= 3 * DAY_MS);
    if (subs.length === 0) return;
    const notices = await readNotices();
    const app = (opts.appUrl ?? 'https://stockguard.dev').replace(/\/+$/, '');
    let changed = false;
    for (const s of subs) {
      if (notices[s.id] === s.expiresAt) continue; // already reminded for this period
      const sent = (await readDeliveries(s.id, 500)).filter((d) => d.ok && d.type !== 'test' && now - d.at < 31 * DAY_MS);
      const alerts = new Set(sent.map((d) => `${d.symbol}:${Math.floor(d.at / 60_000)}`)).size;
      const days = Math.max(1, Math.ceil((s.expiresAt - now) / DAY_MS));
      const who = s.comp ? `design partner ${s.comp.label}` : s.id;
      if (opts.botToken && opts.opsChatId) {
        await sendTelegram(
          { token: opts.botToken, chatId: opts.opsChatId },
          `⏳ <b>${esc(who)}</b> ends in ${days} day${days > 1 ? 's' : ''}. ${alerts} alert${alerts === 1 ? '' : 's'} delivered in the last 30 days. Contact: ${esc(s.contact ?? '—')}`,
        );
      }
      if (opts.botToken && s.telegramChatId) {
        await sendTelegram(
          { token: opts.botToken, chatId: s.telegramChatId },
          `⏳ <b>StockGuard Starter</b> ends in ${days} day${days > 1 ? 's' : ''}.\n` +
            `In the last 30 days StockGuard delivered <b>${alerts}</b> depeg alert${alerts === 1 ? '' : 's'} here before the public channel.\n` +
            `Keep them coming: ${app}/pricing/#buy`,
        );
      }
      notices[s.id] = s.expiresAt;
      changed = true;
    }
    if (changed) await writeNotices(notices);
  } catch (err) {
    console.error('[subs] renewal reminder failed:', err instanceof Error ? err.message : err);
  }
}
