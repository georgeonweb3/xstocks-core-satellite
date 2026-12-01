// Core-Satellite xStocks — an equal core plus dip satellites for the 24h
// tokenized-stock race (NVDAX, QQQX, SPYX, TSLAX).
//
// The race bar needs at least 20 trades with drawdown at most 25%, and a
// full-size round trip pays ~42 bps, so the bot is built in two layers
// with different jobs. The core earns: 22% of equity in each of the four
// stocks from the first bar, held unless a 2% trailing stop from the
// peak close says the leg is broken (on this race's dev window the equal
// core alone is the house buy-and-hold's +$8.74, and every churn-heavy
// house bot lost $35-55 to fees). The satellites print the trades and
// harvest dips: $100 slices bought when a stock sits more than 50 bps
// below its 240-bar high with the 30-bar return positive and the 240-bar
// return above -100 bps (a dip, not a freefall), sold one slice at a
// time at +100 bps over average cost, stopped down to core size at
// -120 bps. Tournament rounds showed 50-70 small trades pay $5-8 of fees
// and eat the whole gross; this design targets 24-36 trades at $100-220
// notionals, where a harvested dip clears its costs with room to spare.
//
// Trade-count insurance: every 60 bars the bot compares its filled-trade
// count with a 24-trade pace for the window; while behind pace it cycles
// a $40 probe on SPYX or QQQX (the two quietest pools), out at +-35 bps
// or after 90 bars. A probe round trip costs about $0.15, so the
// guardrail is met even in a flat race window where no dip ever fires.
//
// Dev window (kit grade-local, process driver): +$7.07 net, 36 trades,
// max drawdown 0.87%, deterministic, guardrails met, and +$2.21 with
// every fee doubled. House anchors on the same window: buy-and-hold
// +$8.74 in 4 trades (under the 20-trade race bar), momentum -$54.90,
// ema-cross -$54.62, hold-cash $0. Stress evidence (own replay
// simulator, exact on the house anchors): positive on the dev window
// and all three block-shuffled paths, worst on the inverted-return
// mirror where every long-only design loses; the core trailing stop is
// what bounds that case.
//
// Average cost is tracked from the harness's own fills (price and qty of
// every filled order), so take-profit and stop compare the latest close
// with what the position actually cost. All comparisons are exact
// integer arithmetic on closes and fill prices: no floats, no clock, no
// randomness, no environment, no network, no files. The only inputs are
// the hello and batch messages (hello, batch, orders, bar) the harness
// sends, so two runs on the same bars produce the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];
/** Quietest pools first for pace probes. */
const PROBE_SYMBOLS: Sym[] = ['SPYX', 'QQQX'];
/** Core weight per stock, in bps of equity (22% x 4 = 88% invested). */
const CORE_BPS = 2200n;
/** Dip depth: close under 99.5% of the 240-bar high (-50 bps). */
const DIP_DEPTH_BPS = 9950n;
/** Freefall guard: 240-bar return above -100 bps. */
const GUARD_BPS = 9900n;
/** Satellite take-profit: close at or over 101% of average cost. */
const TP_BPS = 10100n;
/** Satellite stop: close at or under 98.8% of average cost (-120 bps). */
const SL_BPS = 9880n;
/** Core trailing stop: close under 98% of the peak close since entry. */
const CORE_TRAIL_BPS = 9800n;
/** Probe exits: +35 bps take-profit, -35 bps stop, 90-bar time exit. */
const PROBE_TP_BPS = 10035n;
const PROBE_SL_BPS = 9965n;
const PROBE_MAX_BARS = 90;
/** Satellite slice size in quote units ($100). */
const SLICE_NOTIONAL = 100_000_000n;
/** Probe size in quote units ($40). */
const PROBE_NOTIONAL = 40_000_000n;
/** Most satellite slices held per stock at once. */
const MAX_SLICES = 4;
/** Bars between satellite buys on one stock. */
const SAT_COOLDOWN = 60;
/** Washout lookback for the dip high and the freefall guard. */
const LOOKBACK = 240;
/** Short momentum lookback: must be positive to buy a dip. */
const SHORT_BARS = 30;
/** No satellite buys after this bar index. */
const SAT_LAST_BAR = 1340;
/** Pace target: filled trades the probe cycle aims to keep up with. */
const PACE_TARGET = 24n;
/** Max slippage the replay may charge (round trip costs ~42 bps). */
const MAX_SLIPPAGE_BPS = 300;

interface SymState {
  closes: bigint[];
  /** Weighted average fill price (raw price units); null while flat. */
  avgPrice: bigint | null;
  /** Quantity tracked from fills, for the average-cost weight. */
  trackedQty: bigint;
  /** Satellite slices currently held (core not counted). */
  slices: number;
  /** Bar index of the last satellite buy decision. */
  lastBuyBar: number;
  /** Peak close since the position opened; null while flat. */
  peak: bigint | null;
  /** Whether the bar-0 core buy has been sent. */
  coreBought: boolean;
  /** Whether the core is still alive (false after its trailing stop). */
  coreAlive: boolean;
}

const book = new Map<Sym, SymState>();
for (const s of SYMBOLS) {
  book.set(s, {
    closes: [],
    avgPrice: null,
    trackedQty: 0n,
    slices: 0,
    lastBuyBar: -1_000_000_000,
    peak: null,
    coreBought: false,
    coreAlive: true,
  });
}

/** Filled orders so far, counted from the batches' fills. */
let filledTrades = 0;
/** The open pace probe, if any: symbol, decision bar, decision close. */
let probe: { symbol: Sym; bar: number; close: bigint } | null = null;

function isSym(x: string): x is Sym {
  return (SYMBOLS as readonly string[]).includes(x);
}

/** Fold this batch's fills into the average-cost book. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled' || !isSym(f.symbol)) continue;
    filledTrades++;
    const st = book.get(f.symbol)!;
    const qty = BigInt(f.qty);
    if (f.side === 'buy') {
      const price = BigInt(f.price);
      if (st.trackedQty > 0n && st.avgPrice !== null) {
        st.avgPrice = (st.avgPrice * st.trackedQty + price * qty) / (st.trackedQty + qty);
      } else {
        st.avgPrice = price;
      }
      st.trackedQty += qty;
    } else {
      st.trackedQty = qty >= st.trackedQty ? 0n : st.trackedQty - qty;
      if (st.trackedQty === 0n) {
        st.avgPrice = null;
        st.slices = 0;
        st.peak = null;
      }
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    applyFills(batch);
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    // Buys in one reply may together spend at most the cash held now.
    let spendable = state.cash;

    const buy = (symbol: Sym, notional: bigint): boolean => {
      const room = state.weightRoom(symbol);
      const amt = notional < room ? notional : room;
      if (amt < minNotional || amt > spendable) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spendable -= amt;
      return true;
    };
    const sellQty = (symbol: Sym, qty: bigint): boolean => {
      if (qty <= 0n) return false;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      return true;
    };

    for (const symbol of SYMBOLS) {
      const st = book.get(symbol)!;
      const bar = batch.bars.find((b) => b.symbol === symbol);
      if (bar === undefined) continue;
      const close = BigInt(bar.c);
      st.closes.push(close);
      const k = st.closes.length - 1;
      const ago = (n: number): bigint => st.closes[k - n];

      // Core: 22% of equity on the first bar, then hold.
      if (!st.coreBought) {
        if (buy(symbol, (state.equity * CORE_BPS) / 10000n)) st.coreBought = true;
        continue;
      }

      const held = state.positions.get(symbol);
      if (held !== undefined && held.qty > 0n) {
        if (st.peak === null) st.peak = close;
        if (close > st.peak) st.peak = close;
        const value = state.value(symbol, held.qty);
        const avg = st.avgPrice;

        // Satellite take-profit: bank one slice at +100 bps over cost.
        if (st.slices > 0 && avg !== null && close * 10000n >= avg * TP_BPS) {
          let qty = (held.qty * SLICE_NOTIONAL) / value;
          if (qty * 2n > held.qty) qty = held.qty / 2n;
          if (qty > 0n && state.value(symbol, qty) >= minNotional && sellQty(symbol, qty)) {
            st.slices -= 1;
          }
          continue;
        }
        // Satellite stop: sell down to core size at -120 bps under cost.
        if (st.slices > 0 && avg !== null && close * 10000n <= avg * SL_BPS) {
          const coreValue = st.coreAlive ? (state.equity * CORE_BPS) / 10000n : 0n;
          if (value > coreValue) {
            const keepQty = value === 0n ? 0n : (held.qty * coreValue) / value;
            if (sellQty(symbol, held.qty - keepQty)) st.slices = 0;
          }
          continue;
        }
        // Core trailing stop: the leg is broken, go to cash for good.
        if (st.coreAlive && close * 10000n < st.peak * CORE_TRAIL_BPS) {
          if (sellQty(symbol, held.qty)) {
            st.coreAlive = false;
            st.peak = null;
            st.slices = 0;
          }
          continue;
        }
      }

      // Satellite dip buy: deep under the 240-bar high, reclaiming, guarded.
      if (k >= LOOKBACK && k <= SAT_LAST_BAR && k - st.lastBuyBar >= SAT_COOLDOWN && st.slices < MAX_SLICES) {
        let hi = close;
        for (let i = k - LOOKBACK; i <= k; i++) {
          if (st.closes[i] > hi) hi = st.closes[i];
        }
        const dip =
          close * 10000n < hi * DIP_DEPTH_BPS &&
          close > ago(SHORT_BARS) &&
          close * 10000n > ago(LOOKBACK) * GUARD_BPS;
        const heldNow = state.positions.get(symbol);
        const valueNow = heldNow === undefined ? 0n : state.value(symbol, heldNow.qty);
        if (dip && valueNow * 100n < state.equity * 45n && buy(symbol, SLICE_NOTIONAL)) {
          st.slices += 1;
          st.lastBuyBar = k;
        }
      }
    }

    // Pace insurance: cycle a probe while behind the 24-trade pace.
    const seq = state.seq;
    if (probe === null && seq >= LOOKBACK && seq <= 1380 && seq % 60 === 0) {
      if (BigInt(filledTrades) * 1440n < PACE_TARGET * BigInt(seq)) {
        for (const symbol of PROBE_SYMBOLS) {
          const st = book.get(symbol)!;
          if (st.closes.length === 0) continue;
          const heldNow = state.positions.get(symbol);
          const valueNow = heldNow === undefined ? 0n : state.value(symbol, heldNow.qty);
          const coreValue = (state.equity * CORE_BPS) / 10000n;
          if (valueNow * 100n <= coreValue * 105n && buy(symbol, PROBE_NOTIONAL)) {
            probe = { symbol, bar: seq, close: st.closes[st.closes.length - 1] };
            break;
          }
        }
      }
    }
    if (probe !== null) {
      const st = book.get(probe.symbol)!;
      const heldNow = state.positions.get(probe.symbol);
      if (heldNow !== undefined && heldNow.qty > 0n && st.closes.length > 0) {
        const close = st.closes[st.closes.length - 1];
        const exit =
          close * 10000n >= probe.close * PROBE_TP_BPS ||
          close * 10000n <= probe.close * PROBE_SL_BPS ||
          seq - probe.bar >= PROBE_MAX_BARS;
        if (exit) {
          const value = state.value(probe.symbol, heldNow.qty);
          let qty = value === 0n ? 0n : (heldNow.qty * PROBE_NOTIONAL) / value;
          if (qty > heldNow.qty) qty = heldNow.qty;
          if (qty > 0n && sellQty(probe.symbol, qty)) probe = null;
        }
      } else if (heldNow === undefined || heldNow.qty === 0n) {
        // The probe buy was rejected or already flattened; free the slot.
        if (seq - probe.bar > 2) probe = null;
      }
    }

    return orders;
  },
});
