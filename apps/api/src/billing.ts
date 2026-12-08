/**
 * Paid plans.
 *
 *   GET  /api/plans            price, pay-to address, USDC contract, Builder Code suffix (for the pricing page)
 *   POST /api/subscribe        { txHash, signature, contact? }  verify a USDC payment on Base mainnet → API key
 *   GET  /api/me               (Bearer key) subscription + delivery settings
 *   POST /api/me               (Bearer key) { webhookUrl?, telegramChatId?, symbols?, watchTokens?, contact? }
 *   POST /api/me/test          (Bearer key) send a signed test alert to the webhook / Telegram chat
 *   POST /api/guard/apply      { token, contact, sharePct }  Fee-to-Guard application for a launch token
 *   POST /api/admin/comp       (Bearer STOCKGUARD_ADMIN_TOKEN) { label, days, contact?, webhookUrl?, telegramChatId? }
 *                              complimentary Starter (design partner / trial) → API key; same label extends it
 *
 * Payment proof is on-chain and needs no payment processor: the tx must succeed on Base mainnet and contain a
 * USDC Transfer to PAY_TO. Whoever submits a hash must also sign "StockGuard Starter\ntx: <hash>" with the
 * paying address (EOA or smart wallet, ERC-1271/6492), so nobody can claim a payment they watched go by.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { createPublicClient, http, parseAbiItem, decodeEventLog, type Hex } from 'viem';
import { base } from 'viem/chains';
import {
  BASE_USDC,
  STARTER_PERIOD_DAYS,
  STARTER_NOTE,
  STARTER_PRICE_USDC,
  assertSafeWebhookUrl,
  deliverWebhook,
  hashKey,
  isActive,
  newApiKey,
  newSecret,
  newSubId,
  readBoard,
  readDeliveries,
  readGuardApps,
  readSubscriptions,
  writeGuardApps,
  writeSubscriptions,
  type Subscription,
  type WatchToken,
} from '@stockguard/core';
import type { CheckData } from './check-page.js';

const PAY_TO = (process.env.PAY_TO_ADDRESS?.trim() || '0x80000d4dF2066160E6d0DD60531014E08bD3f726').toLowerCase();
const RPC = process.env.BASE_MAINNET_RPC_URL?.trim() || 'https://mainnet.base.org';
const MAX_PAYMENT_AGE_SEC = 14 * 24 * 3600;
const DAY_MS = 86_400_000;
/** ERC-8021 suffix for Builder Code bc_vrlx48q6, appended to the USDC transfer calldata by the pricing page. */
const BUILDER_SUFFIX = '62635f76726c78343871360b0080218021802180218021802180218021';
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

const client = createPublicClient({ chain: base, transport: http(RPC, { timeout: 12_000 }) });

export const subscribeMessage = (tx: string) => `StockGuard Starter\ntx: ${tx.toLowerCase()}`;

// one writer at a time inside this process: chain the read-modify-write of each file
let subsLock: Promise<unknown> = Promise.resolve();
function withSubs<T>(fn: (subs: Subscription[]) => Promise<{ subs: Subscription[] | null; out: T }>): Promise<T> {
  const run = subsLock.then(async () => {
    const subs = await readSubscriptions();
    const r = await fn(subs);
    if (r.subs) await writeSubscriptions(r.subs);
    return r.out;
  });
  subsLock = run.catch(() => undefined);
  return run;
}

async function notifyOwner(text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = process.env.TELEGRAM_OPS_CHAT_ID?.trim();
  if (!token || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    /* ops note only */
  }
}

export async function sendTelegramTo(chatId: string, text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function bearer(c: Context): string | null {
  const h = c.req.header('authorization') ?? '';
  const m = /^Bearer\s+(sg_live_[A-Za-z0-9_-]{20,})$/.exec(h.trim());
  return m ? m[1] : null;
}

async function findByKey(key: string | null): Promise<Subscription | null> {
  if (!key) return null;
  const h = hashKey(key);
  return (await readSubscriptions()).find((s) => s.keyHash === h) ?? null;
}

/** What the subscriber may see about their own subscription (never the key hash), plus what we delivered. */
async function view(s: Subscription) {
  const { keyHash: _k, ...rest } = s;
  const recent = await readDeliveries(s.id, 20);
  const ok = recent.filter((d) => d.ok);
  return {
    ...rest,
    active: isActive(s),
    daysLeft: Math.max(0, Math.ceil((s.expiresAt - Date.now()) / DAY_MS)),
    deliveries: {
      recent,
      delivered: ok.length,
      failed: recent.length - ok.length,
      medianMs: ok.length ? ok.map((d) => d.ms).sort((a, b) => a - b)[Math.floor(ok.length / 2)] : null,
    },
  };
}

function isAdmin(c: Context): boolean {
  const want = process.env.STOCKGUARD_ADMIN_TOKEN?.trim() ?? '';
  if (want.length < 24) return false; // admin endpoints stay off until a long token is configured
  const got = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function body<T>(c: Context): Promise<Partial<T>> {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? (b as Partial<T>) : {};
  } catch {
    return {};
  }
}

const isHash = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
const isAddr = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const cleanContact = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 80) || null : null);

let botName: { at: number; name: string | null } | null = null;
/** The alert bot's @username (getMe, cached 1 h), so subscribers know which bot to add to their group. */
async function telegramBot(): Promise<string | null> {
  if (botName && Date.now() - botName.at < 3_600_000) return botName.name;
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  let name: string | null = null;
  if (token) {
    try {
      const r = (await (await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(5_000) })).json()) as { result?: { username?: string } };
      name = r.result?.username ?? null;
    } catch {
      name = null;
    }
  }
  botName = { at: Date.now(), name };
  return name;
}

export function registerBilling(app: Hono, deps: { checkToken: (address: string) => Promise<CheckData> }) {
  app.get('/api/plans', async (c) =>
    c.json({
      telegramBot: await telegramBot(),
      chainId: 8453,
      network: 'Base',
      payTo: PAY_TO,
      usdc: BASE_USDC,
      starter: { priceUsdc: STARTER_PRICE_USDC, periodDays: STARTER_PERIOD_DAYS, note: STARTER_NOTE },
      builderCodeSuffix: BUILDER_SUFFIX,
      signMessage: 'StockGuard Starter\\ntx: <tx hash, lower-case>',
    }),
  );

  app.post('/api/subscribe', async (c) => {
    const b = await body<{ txHash: string; signature: string; contact: string }>(c);
    if (!isHash(b.txHash)) return c.json({ error: 'txHash must be a 0x… 32-byte hash' }, 400);
    if (typeof b.signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(b.signature) || b.signature.length > 20_000)
      return c.json({ error: 'signature required (sign the message shown on the page with the paying wallet)' }, 400);
    const tx = b.txHash.toLowerCase() as Hex;

    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: tx });
    } catch {
      return c.json({ error: 'Transaction not found on Base yet. Wait for one confirmation and retry.', retry: true }, 404);
    }
    if (receipt.status !== 'success') return c.json({ error: 'That transaction failed on-chain.' }, 400);

    // sum USDC sent to PAY_TO in this tx, per sender
    const paid = new Map<string, bigint>();
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== BASE_USDC) continue;
      try {
        const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
        if (ev.args.to.toLowerCase() !== PAY_TO) continue;
        const from = ev.args.from.toLowerCase();
        paid.set(from, (paid.get(from) ?? 0n) + ev.args.value);
      } catch {
        /* not a Transfer */
      }
    }
    const [payer, amount] = [...paid.entries()].sort((a, b2) => (b2[1] > a[1] ? 1 : -1))[0] ?? [null, 0n];
    const usdc = Number(amount) / 1e6;
    if (!payer || usdc < STARTER_PRICE_USDC)
      return c.json({ error: `No payment of at least ${STARTER_PRICE_USDC} USDC to ${PAY_TO} in this transaction.` }, 400);

    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    if (Date.now() / 1000 - Number(block.timestamp) > MAX_PAYMENT_AGE_SEC)
      return c.json({ error: 'This payment is older than 14 days. Contact @kailog_dev to activate it.' }, 400);

    let validSig = false;
    try {
      validSig = await client.verifyMessage({ address: payer as Hex, message: subscribeMessage(tx), signature: b.signature as Hex });
    } catch {
      validSig = false;
    }
    if (!validSig) return c.json({ error: 'Signature does not match the wallet that paid. Sign with the paying wallet.' }, 403);

    const months = Math.floor(usdc / STARTER_PRICE_USDC);
    const apiKey = newApiKey();
    type SubOut = { error: string } | { sub: Subscription; renewed: boolean };
    const out = await withSubs<SubOut>(async (subs) => {
      if (subs.some((s) => s.payments.some((p) => p.tx === tx))) return { subs: null, out: { error: 'This payment was already used.' } };
      const now = Date.now();
      const existing = subs.find((s) => s.payer === payer);
      const payment = { tx, amountUsdc: usdc, at: Number(block.timestamp) * 1000 };
      if (existing) {
        existing.payments.push(payment);
        existing.expiresAt = Math.max(existing.expiresAt, now) + months * STARTER_PERIOD_DAYS * DAY_MS;
        existing.keyHash = hashKey(apiKey); // the payer proved control of the wallet: issue a fresh key
        existing.contact = cleanContact(b.contact) ?? existing.contact;
        return { subs, out: { sub: existing, renewed: true } };
      }
      const sub: Subscription = {
        id: newSubId(),
        keyHash: hashKey(apiKey),
        plan: 'starter',
        payer,
        payments: [payment],
        createdAt: now,
        expiresAt: now + months * STARTER_PERIOD_DAYS * DAY_MS,
        contact: cleanContact(b.contact),
        webhookUrl: null,
        webhookSecret: newSecret(),
        telegramChatId: null,
        symbols: [],
        watchTokens: [],
      };
      subs.push(sub);
      return { subs, out: { sub, renewed: false } };
    });
    if ('error' in out) return c.json({ error: out.error }, 409);
    void notifyOwner(`💰 StockGuard Starter ${out.renewed ? 'renewed' : 'new'}: ${usdc} USDC from ${payer}\n${out.sub.id} · contact ${out.sub.contact ?? '—'}\nhttps://basescan.org/tx/${tx}`);
    return c.json({ apiKey, note: 'Shown once. Keep it secret.', subscription: await view(out.sub), renewed: out.renewed });
  });

  app.get('/api/me', async (c) => {
    const sub = await findByKey(bearer(c));
    if (!sub) return c.json({ error: 'Unknown or missing API key (Authorization: Bearer sg_live_…)' }, 401);
    return c.json(await view(sub));
  });

  app.post('/api/me', async (c) => {
    const key = bearer(c);
    const current = await findByKey(key);
    if (!current) return c.json({ error: 'Unknown or missing API key (Authorization: Bearer sg_live_…)' }, 401);
    const b = await body<{ webhookUrl: string | null; telegramChatId: string | null; symbols: string[]; watchTokens: string[]; contact: string }>(c);

    const patch: Partial<Subscription> = {};
    if ('webhookUrl' in b) {
      if (b.webhookUrl == null || b.webhookUrl === '') patch.webhookUrl = null;
      else {
        try {
          patch.webhookUrl = (await assertSafeWebhookUrl(String(b.webhookUrl))).toString();
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : 'bad webhookUrl' }, 400);
        }
      }
    }
    if ('telegramChatId' in b) {
      const v = b.telegramChatId == null ? '' : String(b.telegramChatId).trim();
      if (v && !/^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(v)) return c.json({ error: 'telegramChatId must be a numeric chat id or @channel' }, 400);
      patch.telegramChatId = v || null;
    }
    if ('symbols' in b) {
      if (!Array.isArray(b.symbols) || b.symbols.length > 50) return c.json({ error: 'symbols must be a list (max 50)' }, 400);
      const known = new Set(((await readBoard())?.rows ?? []).map((r) => r.symbol.toUpperCase()));
      const syms = [...new Set(b.symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
      const bad = syms.filter((s) => known.size && !known.has(s));
      if (bad.length) return c.json({ error: `Unknown symbols: ${bad.join(', ')}` }, 400);
      const bySym = new Map(((await readBoard())?.rows ?? []).map((r) => [r.symbol.toUpperCase(), r.symbol]));
      patch.symbols = syms.map((s) => bySym.get(s) ?? s);
    }
    if ('watchTokens' in b) {
      if (!Array.isArray(b.watchTokens) || b.watchTokens.length > 10) return c.json({ error: 'watchTokens must be a list (max 10)' }, 400);
      const list: WatchToken[] = [];
      for (const t of b.watchTokens) {
        if (!isAddr(t)) return c.json({ error: `Not an address: ${String(t).slice(0, 50)}` }, 400);
        const d = await deps.checkToken(t);
        if (d.verdict !== 'PAIRED' || !d.paired?.symbol) return c.json({ error: `${t} is not paired with an official tokenized stock on Base` }, 400);
        list.push({ token: t.toLowerCase(), symbol: d.launch?.symbol ?? null, pairedAddress: d.paired.address.toLowerCase(), pairedSymbol: d.paired.symbol });
      }
      patch.watchTokens = list;
    }
    if ('contact' in b) patch.contact = cleanContact(b.contact);

    const updated = await withSubs(async (subs) => {
      const s = subs.find((x) => x.keyHash === hashKey(key!));
      if (!s) return { subs: null, out: null };
      Object.assign(s, patch);
      return { subs, out: s };
    });
    if (!updated) return c.json({ error: 'Subscription not found' }, 404);
    return c.json(await view(updated));
  });

  app.post('/api/me/test', async (c) => {
    const sub = await findByKey(bearer(c));
    if (!sub) return c.json({ error: 'Unknown or missing API key' }, 401);
    if (!isActive(sub)) return c.json({ error: 'Subscription expired' }, 402);
    const payload = {
      type: 'test',
      subscription: sub.id,
      sentAt: new Date().toISOString(),
      note: 'Test delivery from StockGuard. Real alerts use the same shape with type "depeg" or "recovered".',
    };
    const webhook = sub.webhookUrl ? await deliverWebhook(sub.webhookUrl, sub.webhookSecret, payload) : null;
    const telegram = sub.telegramChatId ? await sendTelegramTo(sub.telegramChatId, '🧪 <b>StockGuard test alert</b>\nDelivery works. Real depeg alerts will arrive here.') : null;
    return c.json({ webhook, telegram });
  });

  app.post('/api/admin/comp', async (c) => {
    if (!isAdmin(c)) return c.json({ error: 'Not found' }, 404);
    const b = await body<{ label: string; days: number; contact: string; webhookUrl: string; telegramChatId: string }>(c);
    const label = typeof b.label === 'string' ? b.label.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) : '';
    if (!label) return c.json({ error: 'label required, e.g. blazephoenix' }, 400);
    const days = Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > 90) return c.json({ error: 'days must be 1-90' }, 400);
    let webhookUrl: string | null = null;
    if (b.webhookUrl) {
      try {
        webhookUrl = (await assertSafeWebhookUrl(String(b.webhookUrl))).toString();
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'bad webhookUrl' }, 400);
      }
    }
    const tg = b.telegramChatId ? String(b.telegramChatId).trim() : '';
    if (tg && !/^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(tg)) return c.json({ error: 'telegramChatId must be a numeric chat id or @channel' }, 400);
    const apiKey = newApiKey();
    const out = await withSubs(async (subs) => {
      const now = Date.now();
      const payer = `comp:${label}`;
      const existing = subs.find((s) => s.payer === payer);
      if (existing) {
        existing.expiresAt = Math.max(existing.expiresAt, now) + days * DAY_MS;
        existing.keyHash = hashKey(apiKey);
        if (webhookUrl) existing.webhookUrl = webhookUrl;
        if (tg) existing.telegramChatId = tg;
        existing.contact = cleanContact(b.contact) ?? existing.contact;
        return { subs, out: existing };
      }
      const sub: Subscription = {
        id: newSubId(),
        keyHash: hashKey(apiKey),
        plan: 'starter',
        payer,
        comp: { label, reason: 'design partner', grantedAt: now },
        payments: [],
        createdAt: now,
        expiresAt: now + days * DAY_MS,
        contact: cleanContact(b.contact),
        webhookUrl,
        webhookSecret: newSecret(),
        telegramChatId: tg || null,
        symbols: [],
        watchTokens: [],
      };
      subs.push(sub);
      return { subs, out: sub };
    });
    return c.json({ apiKey, note: 'Shown once. Send it to the partner privately.', subscription: await view(out) });
  });

  app.post('/api/guard/apply', async (c) => {
    const b = await body<{ token: string; contact: string; sharePct: number }>(c);
    if (!isAddr(b.token)) return c.json({ error: 'token must be a 0x… address' }, 400);
    const contact = cleanContact(b.contact);
    if (!contact) return c.json({ error: 'contact (Telegram or X handle) required' }, 400);
    const share = Number(b.sharePct);
    if (!Number.isFinite(share) || share < 1 || share > 50) return c.json({ error: 'sharePct must be between 1 and 50' }, 400);
    const d = await deps.checkToken(b.token);
    if (d.verdict !== 'PAIRED' || !d.paired?.symbol)
      return c.json({ error: 'This token is not paired with an official tokenized stock on Base, so there is nothing to guard yet.' }, 400);
    const token = b.token.toLowerCase();
    const apps = await readGuardApps();
    if (apps.some((a) => a.token === token && a.status !== 'rejected')) return c.json({ ok: true, status: 'already applied' });
    apps.push({ token, symbol: d.launch?.symbol ?? null, pairedSymbol: d.paired.symbol, launchpad: d.launch?.launchpad ?? null, sharePct: share, contact, status: 'pending', createdAt: Date.now() });
    await writeGuardApps(apps);
    void notifyOwner(`🛡 Fee-to-Guard application: $${d.launch?.symbol ?? token} (paired ${d.paired.symbol}), ${share}% of creator fees · ${contact}\nhttps://stockguard.dev/api/c/${token}`);
    return c.json({ ok: true, status: 'pending', payTo: PAY_TO, pairedSymbol: d.paired.symbol });
  });
}
