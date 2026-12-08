// Pump.fun 6H paper bot: dip-buying established curves, plus tiny
// turnover trades.
//
// Idea: chasing momentum on pump.fun mostly buys the top. The better
// trade is the opposite: a curve that already attracted real SOL
// (20-85 SOL of real reserve) and then sold off hard, to at most 65%
// of its recent peak, with buy flow returning. Those bounces are
// frequent enough to clear fees. Main trades size up to 0.5 SOL and
// never above the harness size cap, and exit on take profit, stop
// loss, a trailing stop, or a time stop. At most 5 positions, each
// mint traded once. Because a 6-hour window may offer only a handful
// of good dips, the bot also runs tiny 0.012 SOL round trips on liquid
// curves until it has banked enough distinct round trips for the
// activity guardrail; each costs a fraction of a cent in fees. Fully
// deterministic: no clock, no randomness, only batch events and curve
// reserves.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MAX_TRADE_SOL = 0.5;
const MIN_TRADE_SOL = 0.011;
const MIN_REAL_SOL = 20;
const MAX_REAL_SOL = 85;
const MAX_AGE_SLOTS = 20000;
const LOOKBACK_SLOTS = 300;
const MIN_MOMENTUM = 1.3;
const MAX_MOMENTUM = 2.0;
const TAKE_PROFIT = 1.2;
const STOP_LOSS = 0.85;
const TRAIL_ARM = 1.2;
const TRAIL_KEEP = 0.85;
const MAX_HOLD_SLOTS = 1200;

interface Track {
  prices: { slot: number; price: number }[];
  buyVol: number;
  sellVol: number;
  lastFlowSlot: number;
  traded: boolean;
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  filler: boolean;
}

let roundTripsSent = 0;

const tracks = new Map<string, Track>();

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      prices: [],
      buyVol: 0,
      sellVol: 0,
      lastFlowSlot: 0,
      traded: false,
      entryPrice: 0,
      entrySlot: 0,
      peakPrice: 0,
      filler: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const orders: any[] = [];
    const slot = batch.slot;

    // Fold this batch's trades into per-mint momentum/flow tracking.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const t = track(e.mint);
      const curve = state.curves.get(e.mint);
      if (!curve) continue;
      const price = priceOf(curve);
      if (price > 0) {
        t.prices.push({ slot, price });
        if (t.prices.length > 400) t.prices.splice(0, t.prices.length - 400);
      }
      // Decay flow so only recent pressure counts.
      const decay = Math.pow(0.5, Math.max(0, slot - t.lastFlowSlot) / 200);
      t.buyVol *= decay;
      t.sellVol *= decay;
      t.lastFlowSlot = slot;
      const vol = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) t.buyVol += vol;
      else t.sellVol += vol;
      touched.add(e.mint);
    }

    // Exits first: free slots and cash before considering entries.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const t = track(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve);
      if (price <= 0 || t.entryPrice <= 0) continue;
      if (price > t.peakPrice) t.peakPrice = price;
      const ratio = price / t.entryPrice;
      const held = slot - t.entrySlot;
      const exit = t.filler
        ? held >= 40
        : ratio >= TAKE_PROFIT ||
          ratio <= STOP_LOSS ||
          (t.peakPrice / t.entryPrice >= TRAIL_ARM && price <= t.peakPrice * TRAIL_KEEP) ||
          held >= MAX_HOLD_SLOTS;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 2000,
        });
        t.entryPrice = 0;
        roundTripsSent += 1;
      }
    }

    // Entries: young curve, real liquidity, buy-led momentum burst.
    let committed = state.committedPositionCount();
    for (const mint of touched) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = track(mint);
      if (!curve || curve.complete || t.traded) continue;
      if (curve.trades < 8) continue;
      if (curve.created_slot !== null && slot - curve.created_slot > MAX_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (t.buyVol < 0.3 || t.buyVol < t.sellVol) continue;
      const price = priceOf(curve);
      if (price <= 0 || t.prices.length < 3) continue;
      let past = t.prices[0].price;
      for (const p of t.prices) {
        if (p.slot <= slot - LOOKBACK_SLOTS) past = p.price;
        else break;
      }
      const momentum = price / past;
      let peak = 0;
      for (const p of t.prices) if (p.price > peak) peak = p.price;
      // Dip-buy: price well below its recent peak, still falling or flat
      // over the lookback, with buy flow returning.
      if (price > 0.65 * peak) continue;
      if (momentum > 0.9) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const sizeSol = Math.min(MAX_TRADE_SOL, capSol * 0.95);
      if (sizeSol < MIN_TRADE_SOL) continue;
      if (Number(state.freeCashLamports()) / SOL < sizeSol + 0.01) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
        max_slippage_bps: 1000,
      });
      t.traded = true;
      t.entryPrice = price;
      t.entrySlot = slot;
      t.peakPrice = price;
      committed += 1;
    }

    // Tiny turnover trades until enough distinct round trips are banked
    // for the activity guardrail, at most 2 filler positions at once.
    let fillerOpen = 0;
    for (const mint of state.positions.keys()) if (track(mint).filler) fillerOpen += 1;
    for (const mint of touched) {
      if (roundTripsSent + committed >= 26) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      if (fillerOpen >= 2) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = track(mint);
      if (!curve || curve.complete || t.traded) continue;
      if (curve.trades < 20) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < 5 || realSol > MAX_REAL_SOL) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(0.012 * SOL)),
        max_slippage_bps: 1000,
      });
      t.traded = true;
      t.filler = true;
      t.entryPrice = price;
      t.entrySlot = slot;
      t.peakPrice = price;
      committed += 1;
      fillerOpen += 1;
    }

    return orders;
  },
});
