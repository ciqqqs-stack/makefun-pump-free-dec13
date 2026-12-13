// Pump.fun 6h Free Paper Replay (Dec 13) — flow-acceleration paper trader.
//
// Design notes
// ------------
// A fresh pump.fun bonding curve has an asymmetric payoff shape: the virtual
// SOL reserve starts near 30 SOL, so a coin entered while its *real* reserve
// is still small can only fall back toward its launch price (a bounded loss),
// while a coin that keeps attracting buyers can multiply. The failure modes
// are equally mechanical: chasing a coin whose price has already gone
// vertical, buying into one whale's wash flow, holding through a creator
// dump, and scalping winners so tightly that the tail never pays for the
// bounded losses. This strategy is built around avoiding those four errors:
//
//   1. Entry requires *accelerating*, broad-based flow: buy share over the
//      last ~120 slots must be at least the buy share over the last ~600
//      slots (momentum is building, not fading), at least 7 distinct buyers
//      must have participated, and no single buyer may account for more than
//      45% of buy volume (whale-dominated flow is exit liquidity, not demand).
//   2. Price discipline: entry is refused once the curve price is more than
//      ~2.1x its launch price, however good the flow looks, and accumulation
//      slices are only added while price stays within +15% of the first fill.
//   3. Creator behaviour is a hard veto both ways: a creator sell before
//      entry disqualifies the coin; a creator sell while holding exits the
//      position immediately, ahead of every other exit rule.
//   4. Exits bank part of a win and let the rest run: 40% is sold at +100%,
//      the remainder rides behind a trailing exit that arms at +60% and
//      triggers on a 28% give-back from the peak. A -28% hard stop, a
//      flow-reversal exit (sell-dominated recent flow while barely in
//      profit), a stagnation exit, and an end-of-window flatten bound the
//      other side.
//
// Position size scales with a simple entry score (flow share, buyer breadth,
// reserve depth) instead of being one fixed stake: 0.12–0.30 SOL targets,
// built in slices because the harness caps each reply's buys at 1% of the
// coin's real reserve. Every buy is at least 0.012 SOL so each completed
// round trip clears the 0.01 SOL guardrail, and a pacing sleeve loosens
// filters late in the window only if the 20-coin round-trip minimum is
// genuinely at risk.
//
// Determinism: no clock, no environment, no Math.random. Elapsed time is
// derived from event timestamps/slots inside the replay, and all candidate
// ordering has a mint-string tie-break, so two executions of the same replay
// produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry filters ---------------------------------------------------------
const ENTRY_AGE_MAX_SLOTS = 500; // ~3-4 minutes after creation
const ENTRY_RESERVE_MIN_SOL = 0.8; // below this the 1% size cap is dust
const ENTRY_RESERVE_MAX_SOL = 7.0; // above this the launch-price floor is far
const ENTRY_MIN_BUYERS = 7; // distinct buyers seen so far
const ENTRY_MIN_BUY_SHARE_SHORT = 0.72; // buy share, last SHORT_WINDOW slots
const ENTRY_MIN_BUY_SHARE_LONG = 0.6; // buy share, last LONG_WINDOW slots
const ENTRY_MAX_WHALE_SHARE = 0.45; // largest single buyer / total buy volume
const ENTRY_MAX_PRICE_MULT = 2.1; // vs launch price: never chase vertical
const ENTRY_MIN_PRICE_MULT = 1.03; // some lift already: not a dead launch
const SHORT_WINDOW = 120;
const LONG_WINDOW = 600;
const MIN_BUY_SOL = 0.012; // every round trip stays above the 0.01 SOL bar
const FIRST_SLICE_FRACTION = 0.4; // of target stake, subject to the size cap

// ---- sizing / accumulation --------------------------------------------------
const TARGET_MIN_SOL = 0.12;
const TARGET_MAX_SOL = 0.3;
const MAX_BUYS_PER_MINT = 7;
const ADD_GAP_SLOTS = 4;
const ADD_RESERVE_MAX_SOL = 9.0;
const ADD_MIN_BUY_SHARE = 0.58; // short-window share must stay buy-dominated
const ADD_PRICE_CEILING = 1.15; // x first-fill price
const ADD_AGE_MAX_SLOTS = 750;

// ---- exits ------------------------------------------------------------------
const STOP_MULT = 0.72; // hard stop at -28% of cost
const TAKE_PROFIT_MULT = 2.0; // bank 40% at +100% …
const TAKE_PROFIT_FRACTION = 0.4;
const TRAIL_ARM_MULT = 1.6; // … trail the rest once up +60%
const TRAIL_KEEP = 0.72; // exit on a 28% give-back from the peak
const REVERSAL_SELL_SHARE = 0.65; // recent flow flipped sell-dominated …
const REVERSAL_MAX_MULT = 1.3; // … while barely in profit: leave early
const STAGNATION_SLOTS = 900; // ~6 min without +25%: recycle the slot
const STAGNATION_GAIN = 1.25;
const MAX_HOLD_SLOTS = 10_800; // ~72 min absolute cap
const DEAD_SLOTS = 1_800; // no trades at all and not winning: drop it

// ---- window / portfolio risk -------------------------------------------------
const ENTRY_UNTIL_HOURS = 5.5; // no fresh risk in the last half hour
const FLATTEN_AT_HOURS = 5.82; // exit ourselves before the harness flatten
const CASH_FLOOR_SOL = 0.4; // never spend the last 0.4 SOL
const DRAWDOWN_HALT = 0.1; // stop entering 10% under starting capital
// Graduated de-risking: stake multiplier by equity drawdown band.
const DRAWDOWN_BANDS: ReadonlyArray<readonly [number, number]> = [
  [0.07, 0.45],
  [0.04, 0.65],
  [0.02, 0.85],
];

// ---- guardrail pacing ---------------------------------------------------------
// The harness requires a >=0.01 SOL round trip on at least 20 coins and
// max drawdown <= 50%. The main sleeve normally clears 20 on its own; the
// filters loosen a notch only when the projected pace is behind, and a
// small-stake fast-exit sleeve switches on late only if still short.
const ROUND_TRIP_TARGET = 20;
const LOOSEN_AFTER_HOURS = 2.0;
const QUOTA_AFTER_HOURS = 3.75;
const QUOTA_UNTIL_HOURS = 5.35;
const QUOTA_STAKE_SOL = 0.03;
const QUOTA_HOLD_SLOTS = 360;

const BUY_SLIPPAGE_BPS = 700; // refuse a spike during the 2-slot latency
const SELL_SLIPPAGE_BPS = 10_000; // a rejected exit is worse than any price
const RETRY_COOLDOWN_SLOTS = 30;
const MAX_ATTEMPTS_PER_MINT = 3;

interface FlowTick {
  slot: number;
  isBuy: boolean;
  sol: number;
}

interface MintStats {
  createdSlot: number;
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>;
  buyVolumeByUser: Map<string, number>;
  totalBuySol: number;
  ticks: FlowTick[]; // last LONG_WINDOW slots, oldest first
  lastTradeSlot: number;
  launchPrice: number; // lamports per token at creation (0 if unseen)
}

interface PositionMeta {
  sleeve: 'main' | 'quota';
  entrySlot: number;
  peakMult: number;
  buys: number;
  lastBuySlot: number;
  entryPrice: number; // lamports per token at first fill
  targetSol: number;
  totalBuyLamports: bigint; // gross buys, for the round-trip guardrail
  bankedProfit: boolean; // partial take-profit already taken
}

export function createStrategy(): Bot {
  const stats = new Map<string, MintStats>();
  const meta = new Map<string, PositionMeta>();
  const everBought = new Set<string>(); // filled buys: never re-enter a mint
  const roundTripped = new Set<string>();
  const attempts = new Map<string, { count: number; lastSlot: number }>();
  let firstSlot: number | null = null;
  let firstTimestamp: number | null = null;
  let lastTimestamp: number | null = null;

  function statsFor(mint: string, slot: number): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        createdSlot: slot,
        creator: null,
        creatorSold: false,
        buyers: new Set(),
        buyVolumeByUser: new Map(),
        totalBuySol: 0,
        ticks: [],
        lastTradeSlot: slot,
        launchPrice: 0,
      };
      stats.set(mint, s);
    }
    return s;
  }

  /** Buy share of volume over the last `window` slots (0 when no flow). */
  function buyShare(s: MintStats, slot: number, window: number): number {
    let buy = 0;
    let sell = 0;
    for (let i = s.ticks.length - 1; i >= 0; i--) {
      const t = s.ticks[i];
      if (t.slot < slot - window) break;
      if (t.isBuy) buy += t.sol;
      else sell += t.sol;
    }
    return buy + sell > 0 ? buy / (buy + sell) : 0;
  }

  /** Largest single buyer's share of all buy volume seen (whale check). */
  function whaleShare(s: MintStats): number {
    if (s.totalBuySol <= 0) return 1;
    let top = 0;
    for (const v of s.buyVolumeByUser.values()) if (v > top) top = v;
    return top / s.totalBuySol;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const feeRate =
        (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) /
        10_000;
      const capitalSol = Number(state.hello.capital.lamports) / LAMPORTS;

      // ---- fold fills into position metadata ------------------------------
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          everBought.add(f.mint);
          const tokens = Number(f.token_amount);
          const existing = meta.get(f.mint);
          if (existing === undefined) {
            meta.set(f.mint, {
              sleeve: 'main',
              entrySlot: f.slot,
              peakMult: 1,
              buys: 1,
              lastBuySlot: f.slot,
              entryPrice: tokens > 0 ? Number(f.quote_lamports) / tokens : 0,
              targetSol: TARGET_MIN_SOL,
              totalBuyLamports: BigInt(f.quote_lamports),
              bankedProfit: false,
            });
          } else {
            existing.buys += 1;
            existing.lastBuySlot = f.slot;
            existing.totalBuyLamports += BigInt(f.quote_lamports);
            if (existing.entryPrice === 0 && tokens > 0) {
              existing.entryPrice = Number(f.quote_lamports) / tokens;
              existing.entrySlot = f.slot;
            }
          }
        } else {
          const m = meta.get(f.mint);
          if (m !== undefined && m.totalBuyLamports >= BigInt(Math.floor(0.01 * LAMPORTS))) {
            roundTripped.add(f.mint);
          }
          if (!state.positions.has(f.mint)) meta.delete(f.mint);
        }
      }

      // ---- fold events into per-mint stats --------------------------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        const ts = e.block_time ?? (e.timestamp !== undefined ? Number(e.timestamp) : null);
        if (ts !== null && Number.isFinite(ts) && ts > 0) {
          if (firstTimestamp === null) firstTimestamp = ts;
          if (lastTimestamp === null || ts > lastTimestamp) lastTimestamp = ts;
        }
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint, e.slot);
          s.createdSlot = e.slot;
          s.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          if (vt > 0) s.launchPrice = Number(e.virtual_quote_reserves) / vt;
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint, e.slot);
          if (s.creator === null) s.creator = e.creator;
          if (s.launchPrice === 0) {
            // First sighting via a trade: approximate launch price from the
            // standard 30 SOL virtual reserve only if reserves look fresh;
            // otherwise leave 0 and skip the price-multiple filter.
            const vq = Number(e.virtual_quote_reserves) / LAMPORTS;
            const vt = Number(e.virtual_token_reserves);
            if (vt > 0 && vq >= 29 && vq <= 34) s.launchPrice = (30 * LAMPORTS) / vt;
          }
          const sol = Number(e.quote_amount) / LAMPORTS;
          if (!e.is_buy && e.user === s.creator) s.creatorSold = true;
          if (e.is_buy) {
            if (s.buyers.size < 256) s.buyers.add(e.user);
            s.buyVolumeByUser.set(e.user, (s.buyVolumeByUser.get(e.user) ?? 0) + sol);
            s.totalBuySol += sol;
          }
          s.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol });
          while (s.ticks.length > 0 && s.ticks[0].slot < slot - LONG_WINDOW) s.ticks.shift();
          s.lastTradeSlot = e.slot;
          touched.add(e.mint);
        }
      }
      // Bound memory: forget long-dead mints we do not hold.
      if (stats.size > 4_000) {
        for (const [mint, s] of stats) {
          if (stats.size <= 3_000) break;
          if (!state.positions.has(mint) && slot - s.lastTradeSlot > 9_000) stats.delete(mint);
        }
      }

      const elapsedHours =
        firstTimestamp !== null && lastTimestamp !== null && lastTimestamp > firstTimestamp
          ? (lastTimestamp - firstTimestamp) / 3_600
          : (slot - (firstSlot ?? slot)) / 9_000;

      const priceOf = (mint: string): number => {
        const c = state.curves.get(mint);
        if (c === undefined || c.virtual_token_reserves === 0n) return 0;
        return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
      };
      const reserveSol = (mint: string): number => {
        const c = state.curves.get(mint);
        return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
      };

      // ---- equity / graduated de-risking -----------------------------------
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, holding] of state.positions) {
        equitySol += (Number(holding.token_amount) * priceOf(mint) * (1 - feeRate)) / LAMPORTS;
      }
      const drawdown = capitalSol > 0 ? 1 - equitySol / capitalSol : 0;
      let stakeScale = 1;
      for (const [band, scale] of DRAWDOWN_BANDS) {
        if (drawdown >= band) {
          stakeScale = scale;
          break;
        }
      }
      const entriesAllowed = elapsedHours < ENTRY_UNTIL_HOURS && drawdown < DRAWDOWN_HALT;

      const orders: OrderInput[] = [];
      const pendingMints = new Set<string>();
      const pendingSells = new Set<string>();
      for (const p of state.pending.values()) {
        pendingMints.add(p.order.mint);
        if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      }
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- exits first ------------------------------------------------------
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSells.has(mint)) continue;
        const m = meta.get(mint);
        const s = stats.get(mint);
        const cost = Number(holding.cost_lamports);
        const value = Number(holding.token_amount) * priceOf(mint) * (1 - feeRate);
        const mult = cost > 0 ? value / cost : 1;
        const heldSlots = m === undefined ? 0 : slot - m.entrySlot;
        if (m !== undefined && mult > m.peakMult) m.peakMult = mult;

        let sellAll = false;
        let sellFraction = 0;
        if (elapsedHours >= FLATTEN_AT_HOURS) sellAll = true;
        else if (s?.creatorSold) sellAll = true; // creator dump: out now
        else if (m?.sleeve === 'quota') {
          sellAll = heldSlots >= QUOTA_HOLD_SLOTS || mult >= 1.18 || mult <= 0.88;
        } else if (mult <= STOP_MULT) sellAll = true;
        else if (m !== undefined && !m.bankedProfit && mult >= TAKE_PROFIT_MULT) {
          sellFraction = TAKE_PROFIT_FRACTION;
          m.bankedProfit = true;
        } else if (m !== undefined && m.peakMult >= TRAIL_ARM_MULT && mult <= m.peakMult * TRAIL_KEEP)
          sellAll = true;
        else if (
          s !== undefined &&
          heldSlots >= 150 &&
          mult < REVERSAL_MAX_MULT &&
          buyShare(s, slot, SHORT_WINDOW) <= 1 - REVERSAL_SELL_SHARE
        )
          sellAll = true;
        else if (heldSlots >= MAX_HOLD_SLOTS) sellAll = true;
        else if (heldSlots >= STAGNATION_SLOTS && mult < STAGNATION_GAIN) sellAll = true;
        else if (
          s !== undefined &&
          heldSlots > 200 &&
          slot - s.lastTradeSlot >= DEAD_SLOTS &&
          mult < 1.1
        )
          sellAll = true;

        if (sellAll) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        } else if (sellFraction > 0) {
          const part = (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
          if (part > 0n && part < holding.token_amount) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: part,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
        }
      }

      if (!entriesAllowed) return orders;

      // ---- guardrail pacing --------------------------------------------------
      const projectedRoundTrips = roundTripped.size + state.positions.size;
      const behindPace =
        elapsedHours > LOOSEN_AFTER_HOURS &&
        projectedRoundTrips < (ROUND_TRIP_TARGET * elapsedHours) / 5.5 + 1;
      const quotaMode =
        elapsedHours > QUOTA_AFTER_HOURS &&
        elapsedHours < QUOTA_UNTIL_HOURS &&
        projectedRoundTrips < ROUND_TRIP_TARGET;

      // ---- entry / accumulation candidates -----------------------------------
      interface Candidate {
        mint: string;
        score: number;
        kind: 'add' | 'main' | 'quota';
        amountSol: number;
        targetSol: number;
      }
      const candidates: Candidate[] = [];

      for (const mint of touched) {
        if (pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (curve === undefined || curve.complete || s === undefined) continue;
        if (s.creatorSold) continue;
        const reserve = reserveSol(mint);
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < MIN_BUY_SOL) continue;
        const age = slot - s.createdSlot;
        const shortShare = buyShare(s, slot, SHORT_WINDOW);
        const longShare = buyShare(s, slot, LONG_WINDOW);

        const holding = state.positions.get(mint);
        if (holding !== undefined) {
          // Accumulate only near the first fill, flow still buy-dominated.
          const m = meta.get(mint);
          if (m === undefined || m.sleeve !== 'main' || m.bankedProfit) continue;
          const costSol = Number(holding.cost_lamports) / LAMPORTS;
          if (m.buys >= MAX_BUYS_PER_MINT || costSol >= m.targetSol) continue;
          if (slot - m.lastBuySlot < ADD_GAP_SLOTS) continue;
          if (reserve > ADD_RESERVE_MAX_SOL || age > ADD_AGE_MAX_SLOTS) continue;
          if (shortShare < ADD_MIN_BUY_SHARE) continue;
          if (m.entryPrice > 0 && priceOf(mint) > m.entryPrice * ADD_PRICE_CEILING) continue;
          const amountSol = Math.min(capSol * 0.98, m.targetSol - costSol);
          if (amountSol >= MIN_BUY_SOL) {
            candidates.push({ mint, score: 10 + shortShare, kind: 'add', amountSol, targetSol: m.targetSol });
          }
          continue;
        }

        if (everBought.has(mint)) continue;
        const attempt = attempts.get(mint);
        if (attempt !== undefined) {
          if (attempt.count >= MAX_ATTEMPTS_PER_MINT) continue;
          if (slot - attempt.lastSlot < RETRY_COOLDOWN_SLOTS) continue;
        }

        const ageMax = behindPace ? 900 : ENTRY_AGE_MAX_SLOTS;
        const reserveMax = behindPace ? 9 : ENTRY_RESERVE_MAX_SOL;
        const minBuyers = behindPace ? 5 : ENTRY_MIN_BUYERS;
        const minShort = behindPace ? 0.66 : ENTRY_MIN_BUY_SHARE_SHORT;
        const priceMult =
          s.launchPrice > 0 && priceOf(mint) > 0 ? priceOf(mint) / s.launchPrice : null;

        const mainOk =
          age <= ageMax &&
          reserve >= ENTRY_RESERVE_MIN_SOL &&
          reserve <= reserveMax &&
          s.buyers.size >= minBuyers &&
          shortShare >= minShort &&
          longShare >= ENTRY_MIN_BUY_SHARE_LONG &&
          shortShare >= longShare - 0.05 && // flow accelerating, not fading
          whaleShare(s) <= ENTRY_MAX_WHALE_SHARE &&
          (priceMult === null ||
            (priceMult >= ENTRY_MIN_PRICE_MULT && priceMult <= ENTRY_MAX_PRICE_MULT));

        if (mainOk) {
          // Score in [0,1]: flow strength, breadth, and depth sweet spot.
          const breadth = Math.min(s.buyers.size, 24) / 24;
          const depth = 1 - Math.min(Math.abs(reserve - 3.5) / 3.5, 1);
          const score = 0.5 * shortShare + 0.3 * breadth + 0.2 * depth;
          const targetSol =
            (TARGET_MIN_SOL + (TARGET_MAX_SOL - TARGET_MIN_SOL) * score) * stakeScale;
          candidates.push({
            mint,
            score,
            kind: 'main',
            amountSol: Math.min(capSol * 0.98, targetSol * FIRST_SLICE_FRACTION),
            targetSol,
          });
        } else if (
          quotaMode &&
          reserve >= 4 &&
          reserve <= 30 &&
          s.buyers.size >= 8 &&
          shortShare >= 0.55 &&
          age <= 3_600
        ) {
          candidates.push({
            mint,
            score: shortShare,
            kind: 'quota',
            amountSol: Math.min(capSol * 0.98, QUOTA_STAKE_SOL),
            targetSol: QUOTA_STAKE_SOL,
          });
        }
      }

      // Adds first (finish what we chose), then best-scored fresh entries;
      // mint string breaks ties so ordering is deterministic.
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );

      let committed = state.committedPositionCount();
      const maxPositions = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      const cashFloor = BigInt(Math.floor(CASH_FLOOR_SOL * LAMPORTS));

      for (const c of candidates) {
        if (orders.length >= maxOrders) break;
        if (c.kind !== 'add' && committed >= maxPositions) continue;
        if (c.amountSol < MIN_BUY_SOL) continue;
        const amount = BigInt(Math.floor(c.amountSol * LAMPORTS));
        if (freeCash - amount - txFee < cashFloor) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= amount + txFee;
        if (c.kind !== 'add') {
          committed += 1;
          const attempt = attempts.get(c.mint) ?? { count: 0, lastSlot: slot };
          attempt.count += 1;
          attempt.lastSlot = slot;
          attempts.set(c.mint, attempt);
          if (!meta.has(c.mint)) {
            meta.set(c.mint, {
              sleeve: c.kind === 'quota' ? 'quota' : 'main',
              entrySlot: slot,
              peakMult: 1,
              buys: 0,
              lastBuySlot: slot,
              entryPrice: 0,
              targetSol: c.targetSol,
              totalBuyLamports: 0n,
              bankedProfit: false,
            });
          }
        }
      }

      return orders;
    },
  };
}
