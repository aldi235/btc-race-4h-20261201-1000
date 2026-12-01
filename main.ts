// Tidegrid — a cbBTC grid scalper for make.fun's btc-race-4h-20261201-1000.
//
// The idea: one-minute cbBTC bars are mostly noise (median |1-minute return|
// ~3 bp, ~8% of bars flat), while a $100 round trip costs ~15 bp in fees,
// slippage and pool impact. No single-minute signal can pay for a trade, so
// the bot harvests swings instead of predicting them:
//
//   * a 40% long core, bought once after warm-up, rides the drift;
//   * a sell grid: every 25 bp the price climbs, one $100 slice is sold,
//     and bought back once the price retraces 23 bp below the slice's fill;
//   * a dip grid: every 25 bp the price falls, one $100 slice is bought
//     (max 3), and sold once the price recovers 23 bp above its fill;
//   * deep-dip buys: if the dip grid is full and the price keeps falling,
//     up to 2 more slices are bought, each 25 bp below the previous dip
//     fill, so a grinding fall still trades instead of stalling;
//   * a buy-side stall reset: if the bot is nearly flat and has not traded
//     for 20 bars, the dip grid is re-centred on the current price, so a
//     runaway rally cannot strand it flat with no trigger;
//   * momentum re-buys: if nearly flat and the price has run 20 bp above
//     the last sell, up to 2 slices are bought back with the trend and
//     exited at +12 bp or stopped at -15 bp.
//
// Two things this bot deliberately does NOT do, both learned the expensive
// way in offline backtests on the dev window: it never sells an underwater
// slice on a bounce (a "sell-side reset" locks in drift losses that later
// recover — it cost ~$13 in backtest), and it never force-exits a stale
// slice on age (same loss-locking, far worse). Holding through a grind is
// cheaper than churning through it; the pace fixes above only ever ADD
// trades that buy lower or rejoin a rally.
//
// A drawdown guard blocks new dip / deep / momentum buys while equity is
// more than 8% below its peak; buybacks and sells keep running.
//
// Determinism: every decision is a pure function of the bars and fills seen
// so far. No clock, no environment, no randomness, no network.

import { runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Grid step in basis points: one log-price level is 10 bp wide. */
const STEP_BPS = 25;
/** Retracement in basis points that closes a grid slice. */
const RETRACE_BPS = 23;
/** Share of the starting cash bought as the long core (40%). */
const CORE_NUM = 40n;
const CORE_DEN = 100n;
/** Bars of history before the first trade. */
const WARMUP_BARS = 40;
/** One grid slice, in USDC. The minimum buy is $100, so slices are that. */
const SLICE_USDC = 100;
/** Most sell-grid slices open at once. */
const MAX_SELL_SLICES = 6;
/** Most dip-grid slices open at once (before the deep-dip extension). */
const MAX_DIP_SLICES = 3;
/** Extra slices bought on a continued fall, 25 bp apart. */
const MAX_DEEP_SLICES = 2;
const DEEP_STEP_BPS = 25;
/** Bars without a fill before the buy-side grid is re-centred (flat only). */
const STALL_BARS = 20;
/** Rally above the last sell that triggers a momentum re-buy, in bp. */
const MOM_RUN_BPS = 20;
/** Momentum slice take-profit / stop-loss, in bp from its fill. */
const MOM_TP_BPS = 15;
const MOM_SL_BPS = 15;
const MAX_MOM_SLICES = 2;
/** Equity drawdown beyond which no new dip/momentum buying happens. */
const DD_GUARD_BPS = 800;
/** Slippage cap per order, in bps. */
const MAX_SLIPPAGE_BPS = 300;

/** One open grid slice: the level it was opened at and its fill price. */
interface Slice {
  level: number;
  fill: number | null;
  kind: 'sell' | 'dip' | 'mom';
}

/** A pending order, waiting for its fill to be reported in a later batch. */
interface Pending {
  slice: Slice;
}

const S = {
  seen: 0,
  started: false,
  nextSell: 0,
  nextBuy: 0,
  lastTradeBar: -1000,
  reanchored: false,
  peakEquity: 1000n * 10n ** 6n,
  lastSellRef: 0,
  deepBought: 0,
  lastDipFill: 0,
  orderNo: 1,
};
const openSells: Slice[] = [];
const openBuys: Slice[] = [];
const pending = new Map<string, Pending>();

function stepSize(): number {
  return STEP_BPS / 10000;
}

function levelOf(priceUsdc: number): number {
  return Math.floor(Math.log(priceUsdc) / stepSize());
}

function sliceUnits(state: BarsState): bigint {
  return BigInt(SLICE_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
}

/** Quantity of the symbol worth `valueUnits` quote units at `priceRaw`. */
function qtyForValue(state: BarsState, valueUnits: bigint, priceRaw: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = valueUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = priceRaw * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/** A sell of about one slice, sized so its value at the latest close clears the minimum. */
function sellQty(state: BarsState, held: bigint): bigint | null {
  const close = state.close(SYMBOL);
  if (close === null) return null;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const targetUnits = BigInt(SLICE_USDC + 1) * 10n ** BigInt(state.hello.capital.quote_scale);
  let qty = qtyForValue(state, targetUnits, close);
  for (let i = 0; i < 4 && state.value(SYMBOL, qty) < minNotional; i++) qty += 1n;
  if (state.value(SYMBOL, qty) < minNotional) return null;
  return qty > held ? held : qty;
}

function freshId(): string {
  return `t${S.orderNo++}`;
}

/** Fold this batch's fills into the grid: confirm fill prices, drop rejected orders. */
function applyFills(state: BarsState, fills: Fill[]): void {
  for (const fill of fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    const slice = p.slice;
    const stack = slice.kind === 'sell' ? openSells : openBuys;
    const idx = stack.indexOf(slice);
    if (fill.status !== 'filled') {
      if (idx >= 0) stack.splice(idx, 1);
      if (slice.kind === 'sell') S.nextSell = Math.min(S.nextSell, slice.level);
      else S.nextBuy = Math.max(S.nextBuy, slice.level);
      continue;
    }
    S.lastTradeBar = S.seen;
    S.reanchored = false;
    const sym = state.symbols.get(fill.symbol);
    const scale = sym === undefined ? 5 : sym.price_scale;
    slice.fill = Number(fill.price) / 10 ** scale;
    if (slice.kind === 'dip') S.lastDipFill = slice.fill;
  }
}

await runBars({
  onBatch(state, batch) {
    applyFills(state, batch.fills);
    const bars = batch.bars.filter((b: Bar) => b.symbol === SYMBOL);
    if (bars.length === 0) return [];
    const bar = bars[bars.length - 1];
    const priceScale = state.symbols.get(SYMBOL)?.price_scale ?? 5;
    const closeUsdc = Number(bar.c) / 10 ** priceScale;
    S.seen += 1;
    if (state.equity > S.peakEquity) S.peakEquity = state.equity;
    const drawdownBps = S.peakEquity > 0n
      ? Number(((S.peakEquity - state.equity) * 10000n) / S.peakEquity)
      : 0;
    const guarded = drawdownBps > DD_GUARD_BPS;
    if (S.seen <= WARMUP_BARS) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const equity = state.equity;
    // Local books, updated as this reply's orders are queued: the harness
    // state does not include them yet, so the guards below must read these,
    // not state, or one bar could queue more buys than the cash covers or
    // more sells than it holds.
    let localCash = state.cash;
    let localPos = state.value(SYMBOL, state.positions.get(SYMBOL)?.qty ?? 0n);
    let localHeld = state.positions.get(SYMBOL)?.qty ?? 0n;
    const close = state.close(SYMBOL)!;

    if (!S.started) {
      const notional = (localCash * CORE_NUM) / CORE_DEN;
      if (notional >= sliceUnits(state)) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: freshId() });
        localCash -= notional;
        localPos += notional;
        localHeld += qtyForValue(state, notional, close);
      }
      S.started = true;
      S.nextSell = levelOf(closeUsdc) + 1;
      S.nextBuy = levelOf(closeUsdc) - 1;
      return orders;
    }

    const lvl = levelOf(closeUsdc);
    const retrace = RETRACE_BPS / 10000;
    const posValue = state.value(SYMBOL, state.positions.get(SYMBOL)?.qty ?? 0n);

    // Stall reset (buy side only): nearly flat and quiet for a while, so
    // re-centre the dip grid on the current price instead of waiting for a
    // dip to a level the rally left far behind. One-shot per quiet spell.
    if (!S.reanchored && S.seen - S.lastTradeBar >= STALL_BARS && posValue * 4n < equity) {
      S.nextBuy = lvl - 1;
      S.reanchored = true;
    }

    // Momentum re-buy: nearly flat, cash available, and the price has run
    // on above the last sell — rejoin the rally with a tight exit.
    const momOpen = openBuys.filter((s) => s.kind === 'mom').length;
    if (
      posValue < sliceUnits(state) && localCash >= sliceUnits(state) * 2n &&
      S.lastSellRef > 0 && momOpen < MAX_MOM_SLICES && !guarded &&
      closeUsdc >= S.lastSellRef * (1 + MOM_RUN_BPS / 10000)
    ) {
      const slice: Slice = { level: lvl, fill: null, kind: 'mom' };
      const id = freshId();
      pending.set(id, { slice });
      openBuys.push(slice);
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceUnits(state), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      localCash -= sliceUnits(state);
      localPos += sliceUnits(state);
      localHeld += qtyForValue(state, sliceUnits(state), close);
      if (orders.length >= 16) return orders;
    }

    // Sell a slice each time the price climbs one grid level.
    while (lvl >= S.nextSell && openSells.length < MAX_SELL_SLICES) {
      if (localPos - sliceUnits(state) < 0n) break;
      const qty = sellQty(state, localHeld);
      if (qty === null || qty === 0n) break;
      const value = state.value(SYMBOL, qty);
      const slice: Slice = { level: S.nextSell, fill: null, kind: 'sell' };
      const id = freshId();
      pending.set(id, { slice });
      openSells.push(slice);
      S.lastSellRef = closeUsdc;
      S.nextSell += 1;
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      localPos -= value;
      localCash += value;
      localHeld -= qty;
      if (orders.length >= 16) return orders;
    }

    // Buy slices back once they have retraced below their fill price.
    // Scan every open slice: the worst-filled slice must not gate the rest.
    for (let i = openSells.length - 1; i >= 0; i--) {
      const s = openSells[i];
      if (s.fill === null || closeUsdc > s.fill * (1 - retrace)) continue;
      if (localCash < sliceUnits(state) || localPos + sliceUnits(state) > equity) break;
      const id = freshId();
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceUnits(state), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      openSells.splice(i, 1);
      S.nextSell = Math.min(S.nextSell, s.level);
      localCash -= sliceUnits(state);
      localPos += sliceUnits(state);
      localHeld += qtyForValue(state, sliceUnits(state), close);
      if (orders.length >= 16) return orders;
    }

    // Buy a slice each time the price falls one grid level.
    const dipOpen = openBuys.filter((s) => s.kind === 'dip').length;
    if (!guarded) {
      let dips = dipOpen;
      while (lvl <= S.nextBuy && dips < MAX_DIP_SLICES) {
        if (localCash - sliceUnits(state) < sliceUnits(state)) break;
        const slice: Slice = { level: S.nextBuy, fill: null, kind: 'dip' };
        const id = freshId();
        pending.set(id, { slice });
        openBuys.push(slice);
        S.nextBuy -= 1;
        dips += 1;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceUnits(state), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        localCash -= sliceUnits(state);
        localPos += sliceUnits(state);
        localHeld += qtyForValue(state, sliceUnits(state), close);
        if (orders.length >= 16) return orders;
      }
      // Deep-dip extension: the dip grid is full and the price keeps
      // falling — buy further slices 25 bp below the last dip fill.
      if (
        dips >= MAX_DIP_SLICES && S.deepBought < MAX_DEEP_SLICES &&
        S.lastDipFill > 0 && closeUsdc <= S.lastDipFill * (1 - DEEP_STEP_BPS / 10000) &&
        localCash - sliceUnits(state) >= sliceUnits(state)
      ) {
        const slice: Slice = { level: S.nextBuy, fill: null, kind: 'dip' };
        const id = freshId();
        pending.set(id, { slice });
        openBuys.push(slice);
        S.nextBuy -= 1;
        S.deepBought += 1;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceUnits(state), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        localCash -= sliceUnits(state);
        localPos += sliceUnits(state);
        localHeld += qtyForValue(state, sliceUnits(state), close);
        if (orders.length >= 16) return orders;
      }
    }

    // Close bought slices: dip slices on a recovery above their fill,
    // momentum slices on take-profit or stop-loss.
    for (let i = openBuys.length - 1; i >= 0; i--) {
      const s = openBuys[i];
      if (s.fill === null) continue;
      let exit = false;
      if (s.kind === 'dip') exit = closeUsdc >= s.fill * (1 + retrace);
      else exit = closeUsdc >= s.fill * (1 + MOM_TP_BPS / 10000) || closeUsdc <= s.fill * (1 - MOM_SL_BPS / 10000);
      if (!exit) continue;
      if (localPos - sliceUnits(state) < 0n) break;
      const qty = sellQty(state, localHeld);
      if (qty === null || qty === 0n) break;
      const value = state.value(SYMBOL, qty);
      const id = freshId();
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      openBuys.splice(i, 1);
      if (s.kind === 'dip') {
        S.nextBuy = Math.max(S.nextBuy, s.level);
        if (S.deepBought > 0) S.deepBought -= 1;
      }
      localPos -= value;
      localCash += value;
      localHeld -= qty;
      if (orders.length >= 16) return orders;
    }
    return orders;
  },
});
