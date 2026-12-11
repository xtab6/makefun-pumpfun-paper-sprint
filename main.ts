// Spike Rider — pump.fun paper-trading bot for make.fun's Pump.fun Paper
// Sprint (pumpfun-replay/v2, 10 SOL paper, 6h replay).
//
// Design (found by sweeping the dev window with the kit's own research
// simulator, then verified with grade-local): buy (almost) every coin at
// the first moment the size cap allows it — the first trade is where the
// edge lives, because most coins spike first and decay after, and the few
// runners pay for the many losers. One buy per coin, 0.05 SOL. Then hold
// with a wide stop and a tight trailing stop once ahead: take profit at
// +80%, cut at -30%, and once a position is +5% up, sell it if it falls
// 5% off its peak. No stale exit — losers are left to the flatten, winners
// are ridden. Deterministic BigInt math only: no clock, no randomness,
// no I/O, no environment reads.

import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// --- Tuned constants (dev-window sweep; see README for the numbers) ---
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL
const MAX_REAL_SOL = 85n * LAMPORTS_PER_SOL; // never buy a nearly-migrated curve
const TP_BPS = 8000n; // take profit: +80% vs cost
const STOP_BPS = 3000n; // hard stop: -30% vs cost
const ARM_BPS = 500n; // arm the trailing stop at +5% vs cost
const TRAIL_BPS = 500n; // once armed, sell 5% off the peak
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1000;
// Adds: one extra buy of a held winner (see onBatch). A round trip's buy
// fills merge, so first buy + add together clear the 0.01 SOL floor the
// guardrail counts (a dust first buy alone would not count).
const ADD_ARM_BPS = 2000n; // add only once the position is +20% up
const ADD_LAMPORTS = 20_000_000n; // 0.02 SOL per add
const MAX_ADDS = 1;
const MIN_ADD_LAMPORTS = 10_000_000n; // 0.01 SOL
// Stale exit: a loser held longer than this is dead money occupying one
// of the 5 slots — sell it so a fresh coin can use the slot.
const MAX_HOLD_SLOTS = 100000;

type Price = { vq: bigint; vt: bigint };

/** (price / base - 1) in bps, floored; negative when price < base. */
function bpsAbove(price: Price, base: Price): bigint {
  if (base.vq <= 0n || base.vt <= 0n || price.vt <= 0n) return -10000n;
  return (price.vq * base.vt * 10000n) / (price.vt * base.vq) - 10000n;
}

/** What selling `tokens` against (vq, vt) pays after 95 + 30 bps curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = (q * 95n + BPS - 1n) / BPS;
  const cf = (q * 30n + BPS - 1n) / BPS;
  const out = q - fee - cf;
  return out > 0n ? out : 0n;
}

interface CoinTrack {
  decided: boolean;
  peakRatioBps: bigint;
  boughtSlot: number;
  adds: number;
}

const coins = new Map<Pubkey, CoinTrack>();

function track(mint: Pubkey): CoinTrack {
  let t = coins.get(mint);
  if (t === undefined) {
    t = { decided: false, peakRatioBps: 0n, boughtSlot: -1, adds: 0 };
    coins.set(mint, t);
  }
  return t;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Exits first: take profit, trailing stop, hard stop.
    // Never double-sell: skip a mint that already has a sell in flight.
    const sellPending = new Set<Pubkey>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') sellPending.add(pend.order.mint);
    }
    for (const [mint, hold] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (hold.token_amount <= 0n || hold.cost_lamports <= 0n) continue;
      const value = sellValue(
        hold.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const ratioBps = (value * 10000n) / hold.cost_lamports - 10000n;
      const t = track(mint);
      if (ratioBps > t.peakRatioBps) t.peakRatioBps = ratioBps;
      const trailHit =
        t.peakRatioBps >= ARM_BPS &&
        ratioBps <= t.peakRatioBps - TRAIL_BPS;
      // Stale exit only frees a slot for a loser: never cut a winner on age.
      const ageHeld = t.boughtSlot >= 0 ? batch.slot - t.boughtSlot : 0;
      const staleHit = ageHeld > MAX_HOLD_SLOTS && ratioBps < 0n;
      if (
        ratioBps >= TP_BPS ||
        ratioBps <= -STOP_BPS ||
        trailHit ||
        staleHit
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: hold.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // Adds: buy more of a held winner so the round trip clears the
    // 0.01 SOL floor. Only while the position is up, only while the
    // size cap allows a real add.
    if (orders.length < maxOrders) {
      const txAdd = state.txFeeLamports();
      let freeAdd = state.freeCashLamports();
      for (const o of orders) {
        freeAdd -= txAdd;
        if (o.side === 'buy') freeAdd -= BigInt(o.quote_lamports);
      }
      for (const [mint, hold] of state.positions) {
        if (orders.length >= maxOrders) break;
        const t = track(mint);
        if (t.adds >= MAX_ADDS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (hold.token_amount <= 0n || hold.cost_lamports <= 0n) continue;
        const value = sellValue(
          hold.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const ratioBps = (value * 10000n) / hold.cost_lamports - 10000n;
        if (ratioBps < ADD_ARM_BPS) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_ADD_LAMPORTS) continue;
        const amount = cap < ADD_LAMPORTS ? cap : ADD_LAMPORTS;
        if (freeAdd < amount + txAdd) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeAdd -= amount + txAdd;
        t.adds += 1;
      }
    }

    // Entries: one buy per coin, at the first batch where the size cap
    // lets a meaningful buy through. Coins are taken in event order.
    if (orders.length < maxOrders) {
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      for (const o of orders) {
        free -= tx;
        if (o.side === 'buy') free -= BigInt(o.quote_lamports);
      }
      let slots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const e of batch.events) {
        if (orders.length >= maxOrders || slots <= 0) break;
        const mint = e.mint;
        const t = track(mint);
        if (t.decided) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          t.decided = true;
          continue;
        }
        if (curve.real_quote_reserves > MAX_REAL_SOL) {
          t.decided = true;
          continue;
        }
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        t.decided = true;
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        free -= amount + tx;
        slots -= 1;
        t.peakRatioBps = 0n;
        t.boughtSlot = batch.slot;
      }
    }
    return orders;
  },
});
