/**
 * Keeps an eye on the Reactive sentinel (StockGuardSentinelV2 on Lasna) from the worker.
 *
 * Why: a reactive contract that runs out of lREACT or falls into debt stops without any error. With the watchdog on,
 * Cron ticks are billed every ~17 min even when nothing happens, so the balance drains steadily.
 *
 * Every SENTINEL_CHECK_MIN (default 10) it reads balance, debt and the watchdog state, estimates the burn rate
 * (top-ups are ignored), saves .data/sentinel.json for the API and the board, and when the balance is low or
 * the sentinel is in debt it warns in the log and, if TELEGRAM_OPS_CHAT_ID is set, in that private chat
 * (at most once every 12 h). The public alert channel is never used for this.
 */
import { createPublicClient, formatEther, http, parseAbi } from 'viem';
import { readSentinelState, writeSentinelState, REACTIVE_LASNA_ID, type SentinelSample, type SentinelState } from '@stockguard/core';
import type { WorkerConfig } from './config.js';
import { lasna, REACTIVE_SYSTEM } from './reactive.js';
import { sendTelegram } from './telegram.js';

const V2_ABI = parseAbi([
  'function watched() view returns (address[])',
  'function watchdogEnabled() view returns (bool)',
  'function maxSilentTicks() view returns (uint8)',
  'function silentTicks() view returns (uint256)',
  'function silenceFired() view returns (bool)',
  'function cronTopic() view returns (uint256)',
]);
const DEBT_ABI = parseAbi(['function debt(address) view returns (uint256)']);
const CRON100 = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70n;
const CRON1000 = 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4n;
const SAMPLE_WINDOW_MS = 48 * 3600_000;
const MIN_SPAN_MS = 2 * 3600_000; // need at least 2 h of samples before quoting a burn rate
const OPS_REPEAT_MS = 12 * 3600_000;

/** lREACT per day, counting only decreases between consecutive samples (a top-up is not negative burn). */
export function burnPerDay(samples: SentinelSample[]): number | null {
  if (samples.length < 2) return null;
  const span = samples[samples.length - 1]!.t - samples[0]!.t;
  if (span < MIN_SPAN_MS) return null;
  let spent = 0;
  for (let i = 1; i < samples.length; i++) {
    const d = samples[i - 1]!.balance - samples[i]!.balance;
    if (d > 0) spent += d;
  }
  return (spent / span) * 86_400_000;
}

export function createSentinelWatch(cfg: WorkerConfig) {
  const rsc = cfg.onchain.rsc;
  if (!rsc) return null;
  const pub = createPublicClient({ chain: lasna, transport: http(cfg.onchain.lasnaRpcUrl) });
  const everyMs = Math.max(2, Number(process.env.SENTINEL_CHECK_MIN ?? 10) || 10) * 60_000;
  const minBalance = Number(process.env.SENTINEL_MIN_LREACT ?? 2) || 2;
  const minDays = Number(process.env.SENTINEL_MIN_DAYS ?? 2) || 2;
  const opsChat = process.env.TELEGRAM_OPS_CHAT_ID?.trim() || null;
  let lastRun = 0;
  let lastOpsAlert = 0;

  async function readWatchdog(): Promise<SentinelState['watchdog']> {
    try {
      const [enabled, maxTicks, ticks, fired, topic, watched] = await Promise.all([
        pub.readContract({ address: rsc!, abi: V2_ABI, functionName: 'watchdogEnabled' }),
        pub.readContract({ address: rsc!, abi: V2_ABI, functionName: 'maxSilentTicks' }),
        pub.readContract({ address: rsc!, abi: V2_ABI, functionName: 'silentTicks' }),
        pub.readContract({ address: rsc!, abi: V2_ABI, functionName: 'silenceFired' }),
        pub.readContract({ address: rsc!, abi: V2_ABI, functionName: 'cronTopic' }),
        pub.readContract({ address: rsc!, abi: V2_ABI, functionName: 'watched' }),
      ]);
      const cron = topic === CRON1000 ? 'Cron1000 (~17 min)' : topic === CRON100 ? 'Cron100 (~2 min)' : 'custom';
      return { enabled, maxSilentTicks: Number(maxTicks), silentTicks: Number(ticks), silenceFired: fired, cron, watched: [...watched] };
    } catch {
      return null; // v1 sentinel: no watchdog
    }
  }

  return {
    /** Cheap to call every tick; does real work at most every SENTINEL_CHECK_MIN. Never throws. */
    async maybeCheck(): Promise<void> {
      if (Date.now() - lastRun < everyMs) return;
      lastRun = Date.now();
      try {
        const [bal, debt, watchdog, prev] = await Promise.all([
          pub.getBalance({ address: rsc }),
          pub.readContract({ address: REACTIVE_SYSTEM, abi: DEBT_ABI, functionName: 'debt', args: [rsc] }),
          readWatchdog(),
          readSentinelState(),
        ]);
        const now = Date.now();
        const balance = Number(formatEther(bal));
        const debtN = Number(formatEther(debt));
        const kept = prev && prev.address.toLowerCase() === rsc.toLowerCase() ? prev.samples.filter((s) => now - s.t < SAMPLE_WINDOW_MS) : [];
        const samples = [...kept, { t: now, balance }];
        const burn = burnPerDay(samples);
        const daysLeft = burn && burn > 0 ? balance / burn : null;
        const status: SentinelState['status'] =
          debtN > 0 ? 'DEBT' : balance < minBalance || (daysLeft !== null && daysLeft < minDays) ? 'LOW' : 'OK';

        await writeSentinelState({ updatedAt: now, address: rsc, chainId: REACTIVE_LASNA_ID, balance, debt: debtN, watchdog, burnPerDay: burn, daysLeft, status, samples });

        if (status !== 'OK') {
          const msg =
            status === 'DEBT'
              ? `Sentinel ${rsc} is in debt (${debtN.toFixed(4)} lREACT): it receives NO events. Send lREACT, then call coverDebt().`
              : `Sentinel ${rsc} is low: ${balance.toFixed(3)} lREACT${daysLeft !== null ? `, about ${daysLeft.toFixed(1)} days left` : ''}. Top up: cast send ${rsc} --value 2ether --rpc-url https://lasna-rpc.rnk.dev/ --account stockguard-deployer`;
          console.warn(`[sentinel] ${msg}`);
          if (opsChat && cfg.telegram && now - lastOpsAlert > OPS_REPEAT_MS) {
            const ok = await sendTelegram({ token: cfg.telegram.token, chatId: opsChat }, `⚠️ StockGuard ops\n${msg}`);
            if (ok) lastOpsAlert = now;
          }
        }
      } catch (err) {
        console.error('[sentinel] check failed:', err instanceof Error ? err.message : err);
      }
    },
  };
}
