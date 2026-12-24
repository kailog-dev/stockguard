import type { AssetDetail, Board, CheckResult, OnchainInfo, SentinelInfo } from './types';

const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '');

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export const fetchBoard = () => get<Board>('/api/board');
export const fetchAsset = (symbol: string) => get<AssetDetail>(`/api/assets/${encodeURIComponent(symbol)}`);
export const fetchOnchain = () => get<OnchainInfo>('/api/onchain');
export const fetchSentinel = () => get<{ sentinel: SentinelInfo | null }>('/api/sentinel').then((r) => r.sentinel);
export const fetchAgentInfo = () => get<{ status: string; payment: { network: string; price: string } | null }>('/api/agent');

/** The same check the share page (/api/c/<address>) renders, so the homepage and the link can never disagree. */
export const checkAddress = (address: string) => get<CheckResult>(`/api/check/${encodeURIComponent(address)}`);

export function apiUrl(path: string): string {
  return `${API_BASE || window.location.origin}${path}`;
}
