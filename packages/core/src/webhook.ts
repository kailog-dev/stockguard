/**
 * Outbound webhooks for paying subscribers, shared by the worker (alerts) and the API (test button).
 *
 * Every request is signed: X-StockGuard-Signature = "sha256=" + HMAC-SHA256(secret, `${timestamp}.${body}`),
 * with X-StockGuard-Timestamp in unix seconds, so a receiver can reject forged or replayed calls.
 *
 * The URL is user-supplied, so this is an SSRF surface: https only, standard port, the host must resolve to
 * public addresses only (no loopback, private, link-local or metadata ranges), and redirects are not followed.
 */
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export function signPayload(secret: string, timestamp: number, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1') return true;
  if (v.startsWith('::ffff:')) {
    const rest = v.slice(7);
    if (isIP(rest) === 4) return isPrivateIp(rest);
    // URL() normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1, so decode the two hex groups back to IPv4
    const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (!m) return true;
    const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
    return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (v.startsWith('64:ff9b:') || v.startsWith('2002:')) return true; // NAT64 / 6to4 can tunnel to private v4
  return v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}

/** Throws a short, user-facing message when the URL may not be called. */
export async function assertSafeWebhookUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('webhookUrl is not a valid URL');
  }
  if (u.protocol !== 'https:') throw new Error('webhookUrl must use https');
  if (u.port && u.port !== '443') throw new Error('webhookUrl must use the default https port');
  if (u.username || u.password) throw new Error('webhookUrl must not contain credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) throw new Error('webhookUrl host is not public');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (addrs.length === 0) throw new Error('webhookUrl host does not resolve');
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error('webhookUrl host is not public');
  return u;
}

export interface WebhookResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

export async function deliverWebhook(url: string, secret: string, payload: unknown, timeoutMs = 8_000): Promise<WebhookResult> {
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const u = await assertSafeWebhookUrl(url);
    const res = await fetch(u, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'StockGuard-Webhook/1',
        'X-StockGuard-Timestamp': String(ts),
        'X-StockGuard-Signature': signPayload(secret, ts, body),
      },
      body,
      signal: ctrl.signal,
    });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, error: null };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.message : 'delivery failed' };
  } finally {
    clearTimeout(timer);
  }
}
