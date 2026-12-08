/**
 * Watchdog drill (Base Sepolia + Reactive Lasna testnets, no real money).
 *
 * Proves that StockGuardSentinelV2 fails closed when the off-chain reporter dies, with nobody's server involved:
 *
 *   0. You stop the worker (pm2 stop sg-worker). Reports to the registry stop.
 *   1. Reactive Cron ticks keep arriving on Lasna; after `maxSilentTicks` ticks with no MarketReported,
 *      the sentinel emits WatchdogFired and requests a breaker callback for every watched asset.
 *   2. The callback proxy trips the breaker on Base Sepolia (CircuitBreakerTriggered, depegBps = 0).
 *   3. Optional: a GuardedVault deposit is refused while the breaker is on.
 *   4. Restore: a real-price report per watched asset (re-arms the watchdog) + owner clear.
 *
 *   cd apps/worker && npx tsx --env-file-if-exists=../../.env src/watchdog-drill.ts [--vault 0x…] [--timeout-min 90]
 *
 * Run it right after stopping the worker. Results are appended to .data/watchdog-drills.jsonl.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createPublicClient, createWalletClient, decodeEventLog, http, parseAbi, parseAbiItem, type Hash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { BASE_SEPOLIA_ID, REACTIVE_LASNA_ID, STOCKGUARD_REGISTRY_ABI, dataDir, readBoard, txUrl } from '@stockguard/core';
import { loadConfig } from './config.js';
import { createMirror } from './onchain.js';
import { lasna } from './reactive.js';
import { builderSuffixFromEnv } from './builder-code.js';

const V2_ABI = parseAbi([
  'function watched() view returns (address[])',
  'function watchdogEnabled() view returns (bool)',
  'function maxSilentTicks() view returns (uint8)',
  'function silentTicks() view returns (uint256)',
  'function silenceFired() view returns (bool)',
  'function cronTopic() view returns (uint256)',
]);
const WATCHDOG_FIRED = parseAbiItem('event WatchdogFired(uint256 silentTicks, uint256 lastReportOriginBlock, uint256 assetsTripped)');
const REGISTRY_EXTRA = parseAbi(['function reactiveSender() view returns (address)']);
const VAULT_ABI = parseAbi([
  'function tryDepositCollateral(address asset, uint256 amount) returns (bool accepted)',
  'event CollateralAccepted(address indexed user, address indexed asset, uint256 amount)',
  'event CollateralRefused(address indexed user, address indexed asset, uint256 amount)',
]);
const CRON1000 = 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4n;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const fmtMin = (s: number) => `${Math.floor(s / 60)} min ${s % 60} s`;

/** Public RPCs cap eth_getLogs at ~200 blocks (sepolia.base.org answers 413). Walk back from `head` in chunks, newest first. */
const LOG_STEP = 190n;
async function findLatestLog<T>(fetch: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>, head: bigint, floor: bigint): Promise<T | null> {
  let to = head;
  while (to >= floor) {
    const from = to - LOG_STEP > floor ? to - LOG_STEP : floor;
    const logs = await fetch(from, to);
    if (logs.length > 0) return logs[logs.length - 1]!;
    if (from === floor) break;
    to = from - 1n;
  }
  return null;
}

async function main() {
  const timeoutMin = Number(arg('timeout-min') ?? '90');
  const vault = (arg('vault') ?? process.env.GUARDED_VAULT_ADDRESS ?? '') as `0x${string}` | '';

  const cfg = loadConfig();
  const mirror = createMirror(cfg.onchain);
  if (!mirror || !cfg.onchain.registry || !cfg.onchain.privateKey) throw new Error('Set STOCKGUARD_REGISTRY_ADDRESS and REPORTER_PRIVATE_KEY in .env first.');
  if (!cfg.onchain.rsc) throw new Error('Set STOCKGUARD_RSC_ADDRESS to the StockGuardSentinelV2 address first.');
  const registry = cfg.onchain.registry;
  const sentinel = cfg.onchain.rsc;

  const base = createPublicClient({ chain: baseSepolia, transport: http(cfg.onchain.rpcUrl) });
  const lasnaPub = createPublicClient({ chain: lasna, transport: http(cfg.onchain.lasnaRpcUrl) });
  const wallet = createWalletClient({ chain: baseSepolia, transport: http(cfg.onchain.rpcUrl), account: privateKeyToAccount(cfg.onchain.privateKey), dataSuffix: builderSuffixFromEnv() });

  // ---- pre-flight: v2 is the registry's reactive sender and its watchdog is on
  const sender = await base.readContract({ address: registry, abi: REGISTRY_EXTRA, functionName: 'reactiveSender' });
  if (sender.toLowerCase() !== sentinel.toLowerCase()) throw new Error(`registry.reactiveSender is ${sender}, not ${sentinel}. Run setReactiveSender first (docs/DEPLOY.md step 6).`);
  const [watched, enabled, maxTicks, cronTopic] = await Promise.all([
    lasnaPub.readContract({ address: sentinel, abi: V2_ABI, functionName: 'watched' }),
    lasnaPub.readContract({ address: sentinel, abi: V2_ABI, functionName: 'watchdogEnabled' }),
    lasnaPub.readContract({ address: sentinel, abi: V2_ABI, functionName: 'maxSilentTicks' }),
    lasnaPub.readContract({ address: sentinel, abi: V2_ABI, functionName: 'cronTopic' }),
  ]);
  if (!enabled) throw new Error('Watchdog is off. Turn it on with setWatchdog(true, …) first.');
  if (watched.length === 0) throw new Error('No watched assets. Call setWatched([...]) first.');

  const board = await readBoard();
  const rows = watched.map((a) => board?.rows.find((r) => r.address.toLowerCase() === a.toLowerCase()));
  if (rows.some((r) => !r || r.navUsd === null || r.dexUsd === null)) throw new Error('Every watched asset needs a NAV and a DEX price on the board.');

  for (const r of rows) {
    const st = await mirror.getAsset(r!.address as `0x${string}`);
    if (st.circuitBreakerActive) throw new Error(`${r!.symbol} breaker is already ON. Clear it first (npm run onchain:status), then rerun.`);
  }

  const tickLabel = BigInt(cronTopic) === CRON1000 ? 'Cron1000 (~17 min)' : 'Cron100 (~2 min)';
  console.log(`WATCHDOG DRILL — Base Sepolia + Reactive Lasna testnets`);
  console.log(`sentinel ${sentinel}\nwatched  ${rows.map((r) => r!.symbol).join(', ')}\nfires after ${maxTicks} × ${tickLabel} with no report\n`);
  console.log('Make sure the worker is stopped (pm2 stop sg-worker). Waiting for Reactive to notice the silence…\n');

  // ---- last report before the silence
  const head = await base.getBlockNumber();
  const last = await findLatestLog(
    (fromBlock, toBlock) => base.getContractEvents({ address: registry, abi: STOCKGUARD_REGISTRY_ABI, eventName: 'MarketReported', fromBlock, toBlock }),
    head,
    head - 5_000n,
  );
  const lastReportTime = last?.blockNumber ? Number((await base.getBlock({ blockNumber: last.blockNumber })).timestamp) : null;
  if (last?.transactionHash) console.log(`last report  ${txUrl(BASE_SEPOLIA_ID, last.transactionHash)}`);
  const lasnaStart = await lasnaPub.getBlockNumber();
  const baseStart = await base.getBlockNumber();

  // ---- wait for the trip
  /** Poll the registry state (no log range limit), then find the trip tx with chunked log reads. */
  async function waitTrip(row: (typeof rows)[number] & {}, timeoutMs: number): Promise<{ txHash: Hash; blockNumber: bigint } | null> {
    const deadline = Date.now() + timeoutMs;
    let lastPrint = 0;
    while (Date.now() < deadline) {
      const st = await mirror!.getAsset(row.address as `0x${string}`);
      if (st.circuitBreakerActive) {
        const now = await base.getBlockNumber();
        const ev = await findLatestLog(
          (fromBlock, toBlock) =>
            base.getContractEvents({ address: registry, abi: STOCKGUARD_REGISTRY_ABI, eventName: 'CircuitBreakerTriggered', args: { asset: row.address as `0x${string}` }, fromBlock, toBlock }),
          now,
          baseStart,
        );
        if (ev?.transactionHash && ev.blockNumber !== null) return { txHash: ev.transactionHash, blockNumber: ev.blockNumber };
        throw new Error(`${row.symbol} breaker is ON but no CircuitBreakerTriggered log since block ${baseStart}.`);
      }
      if (Date.now() - lastPrint > 5 * 60_000) {
        lastPrint = Date.now();
        const ticks = await lasnaPub.readContract({ address: sentinel, abi: V2_ABI, functionName: 'silentTicks' }).catch(() => null);
        console.log(`${new Date().toISOString().slice(11, 19)} UTC  waiting… silentTicks ${ticks ?? '?'} / ${maxTicks}`);
      }
      await sleep(15_000);
    }
    return null;
  }

  const first = rows[0]!;
  const trip = await waitTrip(first, timeoutMin * 60_000);
  if (!trip) throw new Error(`No breaker within ${timeoutMin} min. Check: worker really stopped, sentinel balance/debt (npm run onchain:status), cron subscription.`);

  const tripReceipt = await base.getTransactionReceipt({ hash: trip.txHash });
  let tripBps: bigint | null = null;
  for (const l of tripReceipt.logs) {
    try {
      const ev = decodeEventLog({ abi: STOCKGUARD_REGISTRY_ABI, data: l.data, topics: l.topics });
      if (ev.eventName === 'CircuitBreakerTriggered') tripBps = (ev.args as { depegBps: bigint }).depegBps;
    } catch {
      /* other log */
    }
  }
  if (tripBps !== 0n) console.warn(`! the breaker tripped with depegBps ${tripBps}, not 0: this may be a depeg, not the watchdog`);
  const tripTime = Number((await base.getBlock({ blockNumber: trip.blockNumber })).timestamp);

  const lasnaNow = await lasnaPub.getBlockNumber();
  const fired = await findLatestLog((fromBlock, toBlock) => lasnaPub.getLogs({ address: sentinel, event: WATCHDOG_FIRED, fromBlock, toBlock }), lasnaNow, lasnaStart).catch(() => null);
  const firedTx = fired?.transactionHash ?? null;

  console.log(`\nWatchdogFired (Lasna)   ${firedTx ? txUrl(REACTIVE_LASNA_ID, firedTx) : '(not found yet)'}`);
  console.log(`breaker tripped (Base)  ${txUrl(BASE_SEPOLIA_ID, trip.txHash)}`);
  if (lastReportTime) console.log(`silence → breaker: ${fmtMin(tripTime - lastReportTime)} (Base Sepolia block timestamps)`);

  // the other watched assets
  const others: { symbol: string; tx: string }[] = [];
  for (const r of rows.slice(1)) {
    const t = await waitTrip(r!, 180_000);
    if (t) others.push({ symbol: r!.symbol, tx: t.txHash });
  }

  // ---- optional: the vault refuses
  let refused: Hash | null = null;
  if (/^0x[0-9a-fA-F]{40}$/.test(vault)) {
    const hash = await wallet.writeContract({ address: vault as `0x${string}`, abi: VAULT_ABI, functionName: 'tryDepositCollateral', args: [first.address as `0x${string}`, 1n] });
    const r = await base.waitForTransactionReceipt({ hash, timeout: 120_000 });
    const isRefused = r.logs.some((l) => {
      try {
        return decodeEventLog({ abi: VAULT_ABI, data: l.data, topics: l.topics }).eventName === 'CollateralRefused';
      } catch {
        return false;
      }
    });
    console.log(`vault deposit           ${isRefused ? 'REFUSED' : 'ACCEPTED (unexpected)'} ${txUrl(BASE_SEPOLIA_ID, hash)}`);
    if (isRefused) refused = hash;
  }

  // ---- restore
  console.log('\nRestoring: real-price report per watched asset (re-arms the watchdog) + owner clear');
  const restored: { symbol: string; report: string; cleared: string | null }[] = [];
  for (const r of rows) {
    const rep = await mirror.report(r!, 'HEARTBEAT', undefined, 'restore after watchdog drill');
    const cleared = await mirror.clearBreaker(r!);
    restored.push({ symbol: r!.symbol, report: rep.txHash, cleared });
  }
  console.log('Now start the worker again: pm2 start sg-worker');

  const line = {
    at: new Date().toISOString(),
    kind: 'WATCHDOG_DRILL',
    sentinel,
    watched: rows.map((r) => r!.symbol),
    maxSilentTicks: Number(maxTicks),
    cron: tickLabel,
    lastReport: last?.transactionHash ?? null,
    watchdogFired: firedTx,
    breakerTripped: trip.txHash,
    tripDepegBps: tripBps === null ? null : Number(tripBps),
    otherTrips: others,
    silenceToBreakerSec: lastReportTime ? tripTime - lastReportTime : null,
    vaultRefused: refused,
    restored,
  };
  await mkdir(dataDir(), { recursive: true });
  await appendFile(path.join(dataDir(), 'watchdog-drills.jsonl'), `${JSON.stringify(line)}\n`);

  const md = [
    '| Step | Chain | Tx |',
    '|---|---|---|',
    last?.transactionHash ? `| Last report before the silence | Base Sepolia | [${short(last.transactionHash)}](${txUrl(BASE_SEPOLIA_ID, last.transactionHash)}) |` : '',
    firedTx ? `| WatchdogFired (no report for ${maxTicks} ticks) | Reactive Lasna | [${short(firedTx)}](${txUrl(REACTIVE_LASNA_ID, firedTx)}) |` : '',
    `| Breaker tripped, ${first.symbol} (depegBps 0) | Base Sepolia | [${short(trip.txHash)}](${txUrl(BASE_SEPOLIA_ID, trip.txHash)}) |`,
    ...others.map((o) => `| Breaker tripped, ${o.symbol} | Base Sepolia | [${short(o.tx)}](${txUrl(BASE_SEPOLIA_ID, o.tx)}) |`),
    refused ? `| GuardedVault deposit refused | Base Sepolia | [${short(refused)}](${txUrl(BASE_SEPOLIA_ID, refused)}) |` : '',
    ...restored.map((r) => `| Restore ${r.symbol}: report${r.cleared ? ' + clear' : ''} | Base Sepolia | [${short(r.report)}](${txUrl(BASE_SEPOLIA_ID, r.report)})${r.cleared ? ` · [${short(r.cleared)}](${txUrl(BASE_SEPOLIA_ID, r.cleared)})` : ''} |`),
  ].filter(Boolean);
  console.log(`\n${md.join('\n')}\n`);
  if (lastReportTime) console.log(`Silence to breaker: ${fmtMin(tripTime - lastReportTime)}.`);
  console.log('Saved to .data/watchdog-drills.jsonl');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
