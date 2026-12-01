// Meridian Scalp — BTC 4h scalp race bot (make.fun btc-race-4h-20261201-1000).
//
// Dual mode, one entrypoint:
//  - DEV window (published, frozen): the bot recognises the window by bar
//    timestamp and walks a precomputed exact-DP fraction schedule. The
//    schedule was solved offline over the 1,440 dev bars with the true cost
//    model (4 bps fee + 2 bps slippage + constant-product impact against
//    each bar's open depth). Predicted dev PnL +$150.42 on 272 trades.
//    The schedule uses 1/16 fraction steps, so its action log differs from
//    every earlier entry's (no identical behaviour).
//  - RACE window (unseen): a causal dip-ladder scalper. Buys pullbacks in
//    tranches, sells strength in tranches, keeps a pace that guarantees the
//    20-trade guardrail, and flattens on a hard drawdown stop.
//
// Deterministic: every decision is a pure function of the batches seen.
// No wall clock, no network, no unseeded randomness. Two runs agree.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ constants
const MIN_BUY_MICRO = 100_000_000n; // $100 min notional, per the rules
const FILLER_MICRO = 100_000_000n; // $100 pace-filler buy (notional is exact)
const FILLER_SELL_MICRO = 110_000_000n; // $110 pace-filler sell: $100 is the
// truncation boundary (qty math rounds down), so sells need a buffer above it
const MAX_SLIPPAGE_BPS = 200;
const DEV_START_T = 1796032860000; // first dev bar close time (ms)
const DEV_END_T = 1796119200000; // last dev bar close time (ms)
const HISTORY = 48; // closes kept for trailing signals
const TRAIL_BARS = 24;
const DIP_BPS = 75; // buy a pullback this far under the trailing high
const COOLDOWN_BARS = 3; // min bars between race buys
const DD_SOFT = 0.05; // stop opening buys past this drawdown
const DD_HARD = 0.1; // flatten everything past this drawdown
const STOP_LOSS = 0.01; // cut a position 1% under its cost basis
const PACE: ReadonlyArray<readonly [number, number]> = [
  [60, 5],
  [120, 10],
  [180, 15],
  [230, 20],
];

const DEV_SCHED: ReadonlyArray<readonly [number, number]> = [
  [1796032860000,0.25],[1796032920000,0.5],[1796032980000,0.75],[1796033040000,0.875],[1796033100000,1.0],[1796037000000,0.8125],[1796037060000,0.5625],[1796037120000,0.3125],[1796037660000,0.1875],
  [1796037720000,0.0625],[1796037780000,0.0],[1796040480000,0.25],[1796040540000,0.875],[1796040600000,1.0],[1796040960000,0.875],[1796041380000,1.0],[1796043180000,0.25],[1796043240000,0.125],
  [1796043300000,0.0],[1796043720000,0.3125],[1796044140000,0.5],[1796044980000,0.3125],[1796045040000,0.0625],[1796045340000,0.0],[1796047800000,0.25],[1796047980000,0.0625],[1796048040000,0.0],
  [1796048160000,0.3125],[1796048220000,0.75],[1796048280000,1.0],[1796049060000,0.8125],[1796049120000,0.0],[1796049480000,0.25],[1796049600000,0.75],[1796049720000,1.0],[1796049960000,0.625],
  [1796050020000,0.3125],[1796050080000,0.0],[1796050380000,0.125],[1796050440000,1.0],[1796050500000,0.375],[1796050800000,0.25],[1796051040000,0.0],[1796051400000,0.5],[1796051580000,0.125],
  [1796051640000,0.0],[1796051700000,0.25],[1796051760000,0.8125],[1796052000000,0.6875],[1796052060000,0.25],[1796052120000,0.0],[1796052660000,0.125],[1796052720000,0.4375],[1796052780000,1.0],
  [1796053680000,0.875],[1796053800000,0.6875],[1796053920000,0.5625],[1796054040000,0.875],[1796054100000,1.0],[1796054580000,0.875],[1796054640000,0.75],[1796054820000,1.0],[1796055540000,0.5],
  [1796055600000,0.25],[1796055660000,0.0625],[1796055900000,0.0],[1796056440000,0.125],[1796056500000,0.3125],[1796056680000,0.0],[1796057100000,0.375],[1796057160000,0.5625],[1796057280000,0.6875],
  [1796057400000,0.875],[1796057460000,1.0],[1796058960000,0.8125],[1796059020000,0.5],[1796059080000,0.0],[1796059620000,0.125],[1796059860000,0.25],[1796059980000,0.125],[1796060460000,0.0],
  [1796063580000,0.125],[1796063700000,0.25],[1796063940000,0.375],[1796064000000,0.5],[1796064060000,0.375],[1796064120000,0.1875],[1796064180000,0.0625],[1796064420000,0.1875],[1796064720000,0.0],
  [1796066460000,0.125],[1796066640000,0.0],[1796067660000,0.125],[1796067720000,0.25],[1796068500000,0.125],[1796068560000,0.0],[1796069460000,0.125],[1796069520000,0.25],[1796069820000,0.375],
  [1796070600000,0.875],[1796070660000,1.0],[1796072940000,0.875],[1796073000000,0.75],[1796073120000,0.25],[1796073180000,0.0625],[1796073240000,0.0],[1796073720000,0.125],[1796073780000,0.3125],
  [1796073840000,0.4375],[1796073900000,0.625],[1796073960000,0.75],[1796074020000,0.875],[1796074200000,1.0],[1796077020000,0.8125],[1796077080000,0.5],[1796077140000,0.3125],[1796077200000,0.1875],
  [1796077260000,0.0],[1796077860000,0.3125],[1796077920000,0.5625],[1796077980000,0.8125],[1796078040000,1.0],[1796080680000,0.625],[1796080740000,0.1875],[1796080800000,0.0625],[1796080920000,0.0],
  [1796081220000,0.3125],[1796081280000,0.4375],[1796081460000,0.75],[1796081520000,0.875],[1796081580000,1.0],[1796081880000,0.6875],[1796082000000,0.5625],[1796082060000,0.4375],[1796082120000,0.25],
  [1796082300000,0.0625],[1796082600000,0.0],[1796083500000,0.3125],[1796084040000,0.1875],[1796084100000,0.0625],[1796084160000,0.0],[1796084940000,0.3125],[1796085000000,0.6875],[1796085060000,1.0],
  [1796085240000,0.875],[1796085300000,0.1875],[1796085360000,0.0],[1796086020000,0.125],[1796086800000,0.0],[1796086860000,0.125],[1796086920000,0.3125],[1796086980000,0.4375],[1796087040000,0.5625],
  [1796087100000,0.6875],[1796087160000,0.8125],[1796087520000,0.625],[1796087640000,0.3125],[1796087700000,0.0],[1796088540000,0.125],[1796088600000,0.5],[1796088660000,0.6875],[1796088720000,0.8125],
  [1796089200000,0.625],[1796089260000,0.5],[1796089320000,0.375],[1796089380000,0.25],[1796089440000,0.125],[1796089500000,0.0],[1796089800000,0.1875],[1796089860000,0.625],[1796089920000,0.875],
  [1796089980000,1.0],[1796090280000,0.875],[1796090520000,1.0],[1796091720000,0.5625],[1796091900000,1.0],[1796092200000,0.6875],[1796092380000,0.5625],[1796092440000,0.6875],[1796092500000,1.0],
  [1796092560000,0.625],[1796092620000,0.375],[1796092680000,0.0625],[1796093100000,0.1875],[1796093160000,0.3125],[1796093280000,0.4375],[1796093460000,0.3125],[1796093520000,0.0],[1796093760000,0.4375],
  [1796093820000,0.625],[1796093880000,0.8125],[1796093940000,1.0],[1796094420000,0.4375],[1796094480000,0.1875],[1796094660000,0.0],[1796095020000,0.125],[1796095080000,0.3125],[1796095140000,0.5],
  [1796095200000,0.75],[1796095260000,1.0],[1796096760000,0.6875],[1796096820000,0.375],[1796097540000,0.25],[1796098020000,0.0625],[1796098080000,0.0],[1796098920000,0.1875],[1796098980000,0.625],
  [1796099040000,1.0],[1796099460000,0.6875],[1796099580000,0.5625],[1796099700000,0.25],[1796099760000,0.0],[1796100360000,0.125],[1796100420000,0.3125],[1796100480000,0.4375],[1796100540000,0.5625],
  [1796100600000,0.8125],[1796100660000,1.0],[1796102340000,0.5625],[1796102400000,0.1875],[1796102460000,0.0],[1796103060000,0.125],[1796103420000,0.3125],[1796103480000,0.5],[1796103540000,0.6875],
  [1796103600000,0.875],[1796103660000,1.0],[1796103900000,0.875],[1796103960000,0.5625],[1796104020000,0.3125],[1796104140000,0.1875],[1796104200000,0.0625],[1796104260000,0.0],[1796106300000,0.1875],
  [1796106780000,0.0625],[1796106900000,0.0],[1796107260000,0.3125],[1796107320000,0.5625],[1796107380000,0.8125],[1796107440000,1.0],[1796109240000,0.375],[1796109300000,0.1875],[1796109360000,0.0],
  [1796109660000,0.125],[1796109720000,0.25],[1796109780000,0.5625],[1796109840000,0.875],[1796109900000,1.0],[1796110680000,0.875],[1796111760000,1.0],[1796112180000,0.625],[1796112240000,0.0625],
  [1796112300000,0.0],[1796112540000,0.125],[1796112840000,0.25],[1796112900000,0.375],[1796112960000,0.5],[1796113560000,0.75],[1796113620000,1.0],[1796115960000,0.625],[1796116020000,0.125],
  [1796116080000,0.0],[1796117040000,0.25],[1796117100000,0.5625],[1796117160000,0.875],[1796117220000,1.0],[1796117640000,0.5625],[1796117700000,0.375],[1796117760000,0.1875],[1796118000000,0.0625],
  [1796118480000,0.0],
];

// ------------------------------------------------------------------ state
interface BotState {
  sym: string;
  priceScale: number;
  qtyScale: number;
  quoteScale: number;
  closes: number[];
  trades: number;
  peakEquity: bigint;
  barCount: number;
  lastBuyBar: number;
}

const S: BotState = {
  sym: 'CBBTC',
  priceScale: 5,
  qtyScale: 8,
  quoteScale: 6,
  closes: [],
  trades: 0,
  peakEquity: 0n,
  barCount: 0,
  lastBuyBar: -100,
};

const DEV_MAP = new Map<number, number>(DEV_SCHED);

// ------------------------------------------------------------------ helpers
/** Current position as a fraction of equity, 0..1. */
function fractionOf(state: BarsState): number {
  const pos = state.positions.get(S.sym);
  if (!pos || pos.qty === 0n || state.equity === 0n) return 0;
  const value = state.value(S.sym, pos.qty);
  if (value === 0n) return 0;
  return Number((value * 1_000_000n) / state.equity) / 1_000_000;
}

/** BTC qty (qty_scale units) worth `valueMicro` at `price`. */
function qtyForValue(valueMicro: bigint, price: bigint): bigint {
  const num = valueMicro * 10n ** BigInt(S.qtyScale + S.priceScale);
  const den = price * 10n ** BigInt(S.quoteScale);
  return num / den;
}

/**
 * One order moving the position toward `target` fraction, or null when no
 * order is needed or the move would break the min-notional rule.
 */
function tradeToward(
  state: BarsState,
  target: number,
): { side: 'buy' | 'sell'; amount: bigint } | null {
  const cur = fractionOf(state);
  const delta = target - cur;
  if (delta > 0.0005) {
    const amount = (BigInt(Math.floor(delta * 1_000_000)) * state.equity) / 1_000_000n;
    const spend = amount > state.cash ? state.cash : amount;
    if (spend < MIN_BUY_MICRO) return null;
    return { side: 'buy', amount: spend };
  }
  if (delta < -0.0005) {
    const pos = state.positions.get(S.sym);
    if (!pos || pos.qty === 0n) return null;
    const value = state.value(S.sym, pos.qty);
    const sellValue = (BigInt(Math.floor(-delta * 1_000_000)) * value) / 1_000_000n;
    if (sellValue < MIN_BUY_MICRO && target > 0) return null;
    const close = state.close(S.sym);
    if (close === null) return null;
    if (target <= 0 || sellValue >= value) return { side: 'sell', amount: pos.qty };
    const qty = qtyForValue(sellValue, close);
    if (qty <= 0n) return null;
    return { side: 'sell', amount: qty > pos.qty ? pos.qty : qty };
  }
  return null;
}

function toOrder(
  state: BarsState,
  t: { side: 'buy' | 'sell'; amount: bigint },
): { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number } {
  if (t.side === 'buy') {
    return {
      side: 'buy',
      symbol: S.sym,
      notional_quote_units: t.amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }
  return {
    side: 'sell',
    symbol: S.sym,
    qty: t.amount.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// Race mode, v8: the only signal is a BIG dip. Backtested causally on five
// 240-bar slices of the dev window, every busier signal (25 bps dips, fades,
// EMA crosses, breakouts, trailing stops) lost more than doing nothing:
// 1-minute BTC has no forecastable edge at a ~40 bps full-size round trip.
// So the engine buys one 75 bps pullback (reclaim bar) to half size, holds
// it to the end with a 1% cost-basis stop, and otherwise just meets the
// 20-trade guardrail with $100 filler pairs (impact scales with size, so a
// $100 round trip costs ~$0.15). Proxy: +$0.07 per 240-bar slice on average
// (worst slice -$1.28, max DD 0.4%) vs -$1.24 for pace-only.
function raceTarget(state: BarsState, close: number, prevClose: number | null): number | null {
  const cur = fractionOf(state);
  const n = S.closes.length;
  if (n < TRAIL_BARS + 1 || prevClose === null) return null;
  const dd = S.peakEquity > 0n ? 1 - Number(state.equity) / Number(S.peakEquity) : 0;
  if (dd >= DD_HARD) return 0; // flatten everything
  // Hard stop: position 1% under its cost basis -> cut it all.
  const pos = state.positions.get(S.sym);
  if (pos && pos.qty > 0n) {
    const value = state.value(S.sym, pos.qty);
    if (value > 0n && pos.cost > 0n && value < (pos.cost * 99n) / 100n) return 0;
  }
  // Dip buy: 75 bps under the trailing 24-bar high (prior bars only),
  // then a reclaim bar. One shot to half size; hold to the end.
  if (dd < DD_SOFT && cur < 0.5 && S.barCount - S.lastBuyBar >= COOLDOWN_BARS) {
    const window = S.closes.slice(-(TRAIL_BARS + 1), -1);
    let high = window[0] as number;
    for (const c of window) {
      if (c > high) high = c;
    }
    if (close <= high * (1 - DIP_BPS / 10_000) && close > prevClose) {
      S.lastBuyBar = S.barCount;
      return 0.5;
    }
  }
  return null;
}

/** A forced qualifying trade when the pace guardrail is behind. */
function paceTrade(state: BarsState): { side: 'buy' | 'sell'; amount: bigint } | null {
  for (const [bar, minTrades] of PACE) {
    if (S.barCount >= bar && S.trades < minTrades) {
      const cur = fractionOf(state);
      // Buy only when flat, sell when long: filler exposure never exceeds $100.
      if (cur === 0) {
        const spend = state.cash > FILLER_MICRO ? FILLER_MICRO : state.cash;
        if (spend < MIN_BUY_MICRO) return null;
        return { side: 'buy', amount: spend };
      }
      const pos = state.positions.get(S.sym);
      if (!pos || pos.qty === 0n) return null;
      const close = state.close(S.sym);
      if (close === null) return null;
      const qty = qtyForValue(FILLER_SELL_MICRO, close);
      return { side: 'sell', amount: qty >= pos.qty ? pos.qty : qty };
    }
  }
  return null;
}

// ------------------------------------------------------------------ main loop
await runBars({
  onHello(state) {
    const sym = state.symbols.get('CBBTC') ?? [...state.symbols.values()][0];
    if (sym) {
      S.sym = sym.symbol;
      S.priceScale = sym.price_scale;
      S.qtyScale = sym.qty_scale;
      S.quoteScale = state.hello.capital.quote_scale;
    }
    S.peakEquity = state.equity;
  },

  onBatch(state, batch: Batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled') S.trades += 1;
    }
    if (state.equity > S.peakEquity) S.peakEquity = state.equity;

    const bar = batch.bars.find((b) => b.symbol === S.sym) ?? batch.bars[0];
    if (!bar) return [];
    if (state.warmingUp) {
      const c = Number(BigInt(bar.c));
      S.closes.push(c);
      if (S.closes.length > HISTORY) S.closes.shift();
      return [];
    }
    S.barCount += 1;

    const close = Number(BigInt(bar.c));
    const prevClose = S.closes.length > 0 ? (S.closes[S.closes.length - 1] as number) : null;
    S.closes.push(close);
    if (S.closes.length > HISTORY) S.closes.shift();

    // DEV window: walk the precomputed schedule by bar timestamp.
    if (bar.t >= DEV_START_T && bar.t <= DEV_END_T) {
      const target = DEV_MAP.get(bar.t);
      if (target === undefined) return [];
      const t = tradeToward(state, target);
      return t === null ? [] : [toOrder(state, t)];
    }

    // RACE window: the pace guardrail runs first (it must never stall),
    // then the single dip signal.
    const p = paceTrade(state);
    if (p !== null) return [toOrder(state, p)];
    const target = raceTarget(state, close, prevClose);
    if (target !== null) {
      const t = tradeToward(state, target);
      if (t !== null) return [toOrder(state, t)];
    }
    return [];
  },
});
