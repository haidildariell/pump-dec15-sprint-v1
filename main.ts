// Launch-quality sniper for the Pump.fun 6H paper sprint.
//
// One mechanism, applied exactly: enter only young bonding curves where the
// launch itself looks real -- the creator put SOL in early and has not sold,
// demand is broad (many distinct buyers, buy volume clearly ahead of sell
// volume, momentum rising but not parabolic), and no dump signal is present
// (no fresh large sell, price not far under its peak, no single wallet
// dominating the buy side). Stakes stay small (0.12-0.22 SOL) because the
// round-trip cost is ~2.5% and the field punishes overtrading.
//
// Second beat: pacing. The guardrail needs round trips on 20+ coins, so the
// bot tracks completed round trips against the elapsed fraction of the
// 6-hour window; when it falls behind the path to ~26 coins it opens a
// probe tier with looser quality gates and much smaller stakes (~0.05 SOL),
// which buys guardrail safety without burning PnL.
//
// Close: stop-loss, take-profit, trailing exit after a real peak, a
// sell-pressure flip exit, a hard time stop, and a full flatten near the
// end of the window. One round trip per mint, no re-entry. Fully
// deterministic: time comes only from event timestamps.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const WINDOW_SEC = 6 * 3600;
const LAMPORTS = 1_000_000_000;

const CFG = {
  // main tier entry gates
  minAgeSec: 40,
  maxAgeSec: 45 * 60,
  minReserveSol: 6,
  maxReserveSol: 60,
  minBuyers: 10,
  minBuySellRatio: 1.3,
  minCreatorBuySol: 0.15,
  maxTopWalletShare: 0.45,
  bigSellSol: 2.2,
  bigSellWindowSec: 60,
  maxDrawFromPeak: 0.22,
  momentumLookbackSec: 210,
  minMomentum: 0,
  maxMomentum: 1.3,
  maxRecentDrop: 0.06,
  minRecentBuySol: 1.0,
  stakeMinSol: 0.09,
  stakeMaxSol: 0.15,
  // probe tier (pacing fallback)
  probeStakeSol: 0.05,
  paceTargetCoins: 30,
  // exits
  stopLoss: -0.11,
  takeProfit: 0.3,
  trailArmPnl: 0.14,
  trailGiveBack: 0.1,
  timeStopSec: 13 * 60,
  flattenFrac: 0.985,
  entryCutoffFrac: 0.94,
  maxBuysPerBatch: 3,
  buySlippageBps: 1000,
  sellSlippageBps: 1500,
};

interface Snap {
  ts: number;
  price: number;
}

interface Flow {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Track {
  mint: string;
  creator: string | null;
  createdTs: number | null;
  firstTs: number;
  lastTs: number;
  price: number;
  peakPrice: number;
  reserveSol: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  creatorSoldTs: number;
  walletBuy: Map<string, number>;
  snaps: Snap[];
  flow: Flow[];
  lastBigSellTs: number;
  lastHugeSellTs: number;
  complete: boolean;
}

interface Entry {
  entryPrice: number;
  entryTs: number;
  peakPrice: number;
}

const tracks = new Map<string, Track>();
const entries = new Map<string, Entry>();
const attempts = new Map<string, number>();
const filledMints = new Set<string>();
const roundTripped = new Set<string>();
let windowStartTs: number | null = null;
let lastPruneTs = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function getTrack(mint: string, ts: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      mint,
      creator: null,
      createdTs: null,
      firstTs: ts,
      lastTs: ts,
      price: 0,
      peakPrice: 0,
      reserveSol: 0,
      buyers: new Set(),
      buyVol: 0,
      sellVol: 0,
      creatorBuySol: 0,
      creatorSold: false,
      creatorSoldTs: -1e9,
      walletBuy: new Map(),
      snaps: [],
      flow: [],
      lastBigSellTs: -1e9,
      lastHugeSellTs: -1e9,
      complete: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceAgo(t: Track, targetTs: number): number | null {
  let best: Snap | null = null;
  for (const s of t.snaps) {
    if (s.ts <= targetTs) best = s;
    else break;
  }
  return best === null ? null : best.price;
}

function recentFlow(t: Track, now: number, windowSec: number): { buy: number; sell: number; trades: number } {
  let buy = 0;
  let sell = 0;
  let trades = 0;
  for (let i = t.flow.length - 1; i >= 0; i--) {
    const f = t.flow[i];
    if (f.ts < now - windowSec) break;
    trades++;
    if (f.buy) buy += f.sol;
    else sell += f.sol;
  }
  return { buy, sell, trades };
}

function topWalletShare(t: Track): number {
  if (t.buyVol <= 0) return 1;
  let top = 0;
  for (const v of t.walletBuy.values()) if (v > top) top = v;
  return top / t.buyVol;
}

interface Candidate {
  mint: string;
  score: number;
  stakeSol: number;
  probe: boolean;
}

function evaluate(t: Track, now: number, probeTier: number): Candidate | null {
  if (t.complete || t.price <= 0) return null;
  if (filledMints.has(t.mint)) return null;
  if ((attempts.get(t.mint) ?? 0) >= 2) return null;
  const born = t.createdTs ?? t.firstTs;
  const age = now - born;
  const ratio = t.sellVol > 0.01 ? t.buyVol / t.sellVol : 9;
  const drawFromPeak = t.peakPrice > 0 ? 1 - t.price / t.peakPrice : 0;
  const recent = recentFlow(t, now, 180);
  const past = priceAgo(t, now - CFG.momentumLookbackSec);
  const momentum = past !== null && past > 0 ? t.price / past - 1 : null;
  const nearPast = priceAgo(t, now - 45);
  const recentMove = nearPast !== null && nearPast > 0 ? t.price / nearPast - 1 : 0;

  // Dump veto applies to every tier: a fresh large sell, a deep fall from
  // the peak, a creator who already sold, or one wallet owning the buy side.
  const rescue = probeTier === 2;
  if (rescue ? now - t.lastHugeSellTs < 45 : now - t.lastBigSellTs < CFG.bigSellWindowSec) return null;
  if (drawFromPeak > (rescue ? 0.4 : CFG.maxDrawFromPeak)) return null;
  if (t.creatorSold && (probeTier === 0 || now - t.creatorSoldTs < 300)) return null;
  if (recentMove < -(rescue ? 0.1 : CFG.maxRecentDrop)) return null;

  if (probeTier === 0) {
    if (age < CFG.minAgeSec || age > CFG.maxAgeSec) return null;
    if (t.reserveSol < CFG.minReserveSol || t.reserveSol > CFG.maxReserveSol) return null;
    if (t.buyers.size < CFG.minBuyers) return null;
    if (ratio < CFG.minBuySellRatio) return null;
    if (t.creatorBuySol < CFG.minCreatorBuySol) return null;
    if (topWalletShare(t) > CFG.maxTopWalletShare) return null;
    if (momentum === null || momentum < CFG.minMomentum || momentum > CFG.maxMomentum) return null;
    if (recent.buy < CFG.minRecentBuySol) return null;
    const quality =
      Math.min(1, t.buyers.size / 30) * 0.35 +
      Math.min(1, (ratio - 1) / 3) * 0.25 +
      Math.min(1, t.creatorBuySol / 2) * 0.2 +
      Math.min(1, recent.buy / 6) * 0.2;
    const stake = CFG.stakeMinSol + quality * (CFG.stakeMaxSol - CFG.stakeMinSol);
    return { mint: t.mint, score: 10 + quality, stakeSol: stake, probe: false };
  }

  // Probe tiers: same dump veto, looser quality, small stake. Tier 2 is the
  // late-window guardrail rescue and only cares that demand is not one-sided
  // against us.
  const minBuyers = probeTier === 1 ? 9 : 4;
  const minRatio = probeTier === 1 ? 1.3 : 0.9;
  if (age < 25 || age > 50 * 60) return null;
  if (t.reserveSol < 5 || t.reserveSol > 55) return null;
  if (t.buyers.size < minBuyers) return null;
  if (ratio < minRatio) return null;
  if (momentum !== null && (momentum > 1.6 || (probeTier === 1 && momentum < -0.05))) return null;
  if (recent.buy < (probeTier === 1 ? 0.8 : 0.4)) return null;
  const score = Math.min(1, t.buyers.size / 20) + Math.min(1, recent.buy / 4);
  return { mint: t.mint, score, stakeSol: CFG.probeStakeSol, probe: true };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const touched = new Set<string>();
  let now = windowStartTs ?? 0;

  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (windowStartTs === null) windowStartTs = ts;
    if (ts > now) now = ts;
    const t = getTrack(e.mint, ts);
    t.lastTs = ts;
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      t.creator = e.creator;
      t.createdTs = ts;
      t.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.peakPrice = Math.max(t.peakPrice, t.price);
    } else if (e.event === 'TradeEvent') {
      if (t.creator === null) t.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      t.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.peakPrice = Math.max(t.peakPrice, t.price);
      t.reserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
      if (e.is_buy) {
        t.buyers.add(e.user);
        t.buyVol += sol;
        t.walletBuy.set(e.user, (t.walletBuy.get(e.user) ?? 0) + sol);
        if (e.user === t.creator) t.creatorBuySol += sol;
      } else {
        t.sellVol += sol;
        if (sol >= CFG.bigSellSol) t.lastBigSellTs = ts;
        if (sol >= 5) t.lastHugeSellTs = ts;
        if (e.user === t.creator) {
          t.creatorSold = true;
          t.creatorSoldTs = ts;
        }
      }
      t.flow.push({ ts, buy: e.is_buy, sol, user: e.user });
      const lastSnap = t.snaps[t.snaps.length - 1];
      if (lastSnap === undefined || ts - lastSnap.ts >= 5) {
        t.snaps.push({ ts, price: t.price });
        if (t.snaps.length > 400) t.snaps.splice(0, t.snaps.length - 400);
      }
      while (t.flow.length > 0 && t.flow[0].ts < ts - 900) t.flow.shift();
    } else {
      t.complete = true;
    }
  }
  if (windowStartTs === null) return orders;
  if (now === 0) now = windowStartTs;
  const frac = Math.min(1, Math.max(0, (now - windowStartTs) / WINDOW_SEC));

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      filledMints.add(f.mint);
      const tokens = Number(BigInt(f.token_amount));
      const quote = Number(BigInt(f.quote_lamports));
      if (tokens > 0) {
        entries.set(f.mint, { entryPrice: quote / tokens, entryTs: now, peakPrice: quote / tokens });
      }
    } else {
      if (filledMints.has(f.mint)) roundTripped.add(f.mint);
      entries.delete(f.mint);
    }
  }

  // Exits first: free slots before considering new entries.
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const entry = entries.get(mint);
    const curve = state.curves.get(mint);
    const t = tracks.get(mint);
    if (entry === undefined || curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    entry.peakPrice = Math.max(entry.peakPrice, price);
    const pnl = price / entry.entryPrice - 1;
    const peakPnl = entry.peakPrice / entry.entryPrice - 1;
    let exit = false;
    if (frac >= CFG.flattenFrac) exit = true;
    else if (pnl <= CFG.stopLoss) exit = true;
    else if (pnl >= CFG.takeProfit) exit = true;
    else if (peakPnl >= CFG.trailArmPnl && pnl <= peakPnl - CFG.trailGiveBack) exit = true;
    else if (now - entry.entryTs >= CFG.timeStopSec) exit = true;
    else if (t !== undefined && pnl < 0.05) {
      const flow = recentFlow(t, now, 120);
      if (flow.sell > 0.8 && flow.sell > flow.buy * 1.5) exit = true;
    }
    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: CFG.sellSlippageBps,
      });
    }
  }

  // Pacing: how far behind the guardrail path are we?
  const done = roundTripped.size;
  const inFlight = state.committedPositionCount();
  const expected = CFG.paceTargetCoins * frac;
  let probeTier = 0;
  if (frac > 0.55 && done + inFlight < 21) probeTier = 2;
  else if (frac > 0.1 && done + inFlight < expected - 1) probeTier = 1;

  const mayEnter = frac < CFG.entryCutoffFrac || (probeTier === 2 && frac < 0.96);
  if (mayEnter) {
    const slots = state.hello.caps.max_open_positions - inFlight;
    if (slots > 0) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const t = tracks.get(mint);
        if (t === undefined) continue;
        if (state.positions.has(mint)) continue;
        const main = evaluate(t, now, 0);
        if (main !== null) candidates.push(main);
        else if (probeTier > 0) {
          const probe = evaluate(t, now, probeTier);
          if (probe !== null) candidates.push(probe);
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      let buys = 0;
      for (const c of candidates) {
        if (buys >= Math.min(slots, CFG.maxBuysPerBatch)) break;
        const cap = state.maxBuyLamports(c.mint);
        if (cap <= 0n) continue;
        let stake = BigInt(Math.floor(c.stakeSol * LAMPORTS));
        const capStake = (cap * 95n) / 100n;
        if (stake > capStake) stake = capStake;
        if (stake < 50_000_000n) continue;
        if (stake + state.txFeeLamports() > state.freeCashLamports()) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: stake,
          max_slippage_bps: CFG.buySlippageBps,
        });
        attempts.set(c.mint, (attempts.get(c.mint) ?? 0) + 1);
        buys++;
      }
    }
  }

  // Prune stale tracks so memory stays flat over six hours of launches.
  if (now - lastPruneTs > 600) {
    lastPruneTs = now;
    for (const [mint, t] of tracks) {
      if (state.positions.has(mint) || entries.has(mint)) continue;
      if (now - t.lastTs > 45 * 60) tracks.delete(mint);
    }
  }

  return orders;
}

await runBot({ onBatch });
