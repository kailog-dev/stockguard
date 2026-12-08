/**
 * Paid plans, stored as plain JSON next to the rest of the data (single writer: the API).
 *
 *   .data/subscriptions.json   Starter subscriptions (paid in USDC on Base mainnet, verified on-chain)
 *   .data/guard-apps.json      Fee-to-Guard applications from launch-token creators
 *
 * The worker only reads subscriptions.json to deliver alerts. API keys are never stored: only their SHA-256.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from './store.js';

/** Starter price in USDC. STARTER_PRICE_USDC overrides it (e.g. 1 for an end-to-end payment test, or a founding price). */
export const STARTER_PRICE_USDC = (() => {
  const v = Number(process.env.STARTER_PRICE_USDC);
  return Number.isFinite(v) && v >= 1 && v <= 10_000 ? v : 99;
})();
/** Optional one-line offer shown under the price, e.g. "Founding price for the first 3 teams". */
export const STARTER_NOTE = process.env.STARTER_NOTE?.trim().slice(0, 120) || null;
export const STARTER_PERIOD_DAYS = 30;
/** USDC on Base mainnet (6 decimals). */
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

export interface WatchToken {
  token: string; // launch token (lower-case), e.g. a Clanker token
  symbol: string | null; // its ticker, for messages
  pairedAddress: string; // the official stock it trades against (lower-case)
  pairedSymbol: string; // e.g. MSTRc
}

export interface Subscription {
  id: string; // short public id, e.g. sub_3f9a…
  keyHash: string; // sha256(api key)
  plan: 'starter';
  payer: string; // address that sent the USDC (lower-case); "comp:<label>" for a complimentary plan
  /** Complimentary plan granted by the owner (design partner, trial). Converts to paid by paying from any wallet. */
  comp?: { label: string; reason: string; grantedAt: number } | null;
  payments: { tx: string; amountUsdc: number; at: number }[];
  createdAt: number;
  expiresAt: number;
  contact: string | null; // Telegram handle or email, for support
  webhookUrl: string | null;
  webhookSecret: string; // HMAC key for X-StockGuard-Signature
  telegramChatId: string | null; // chat where our bot is a member
  symbols: string[]; // empty = every stock
  watchTokens: WatchToken[];
}

export interface GuardApplication {
  token: string;
  symbol: string | null;
  pairedSymbol: string;
  launchpad: string | null;
  sharePct: number;
  contact: string;
  status: 'pending' | 'active' | 'rejected';
  createdAt: number;
}

const subsFile = () => path.join(dataDir(), 'subscriptions.json');
const deliveriesFile = () => path.join(dataDir(), 'deliveries.jsonl');
const guardFile = () => path.join(dataDir(), 'guard-apps.json');

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
}
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 1), { mode: 0o600 });
  await rename(tmp, file);
}

export const readSubscriptions = () => readJson<Subscription[]>(subsFile(), []);
export const writeSubscriptions = (s: Subscription[]) => writeJsonAtomic(subsFile(), s);
export const readGuardApps = () => readJson<GuardApplication[]>(guardFile(), []);
export const writeGuardApps = (g: GuardApplication[]) => writeJsonAtomic(guardFile(), g);

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
export const newApiKey = () => 'sg_live_' + randomBytes(24).toString('base64url');
export const newSecret = () => 'whsec_' + randomBytes(24).toString('base64url');
export const newSubId = () => 'sub_' + randomBytes(6).toString('hex');

export const isActive = (s: Subscription, now = Date.now()) => s.expiresAt > now;

/** Does this alert concern the subscriber? Either the stock itself, or a launch token they watch that is paired with it. */
export function matchesSubscription(s: Subscription, stockSymbol: string): { stock: boolean; tokens: WatchToken[] } {
  const sym = stockSymbol.toUpperCase();
  const tokens = s.watchTokens.filter((w) => w.pairedSymbol.toUpperCase() === sym);
  // no symbol list = every stock; launch tokens they watch always match through their pair asset
  const stock = s.symbols.length === 0 || s.symbols.some((x) => x.toUpperCase() === sym);
  return { stock, tokens };
}

// ---- delivery log (single writer: the worker) -------------------------------------------------
// Every alert we push is recorded, so a subscriber can see what StockGuard did for them ("12 alerts delivered,
// fastest 0.4 s") instead of having to trust that it works. That record is what makes the next payment easy.
export interface DeliveryRecord {
  sub: string;
  at: number;
  type: 'depeg' | 'recovered' | 'test';
  symbol: string | null;
  gapPct: number | null;
  channel: 'webhook' | 'telegram';
  ok: boolean;
  status: number | string | null;
  ms: number;
}

export async function appendDelivery(r: DeliveryRecord): Promise<void> {
  await mkdir(dataDir(), { recursive: true });
  const { appendFile } = await import('node:fs/promises');
  await appendFile(deliveriesFile(), JSON.stringify(r) + '\n');
}

/** Latest deliveries for one subscription, newest first. Reads the tail of the log only. */
export async function readDeliveries(sub: string, limit = 20): Promise<DeliveryRecord[]> {
  let text = '';
  try {
    const { open } = await import('node:fs/promises');
    const fh = await open(deliveriesFile(), 'r');
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
  const out: DeliveryRecord[] = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const r = JSON.parse(lines[i]) as DeliveryRecord;
      if (r.sub === sub) out.push(r);
    } catch {
      /* first line may be cut */
    }
  }
  return out;
}
