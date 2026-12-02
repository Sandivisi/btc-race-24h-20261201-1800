// One Big Ride — a cbBTC trend rider for the 24h BTC race.
//
// Idea, in one paragraph: Bitcoin's big 24-hour moves arrive as one slow,
// hours-long drift, not as a stream of one-minute wiggles. The four 24h
// races before this one were all won by bots that traded two or three
// times, bought a real move with (nearly) everything, and then simply
// stayed on it with a trailing stop until the drift died. Bots that
// traded every wiggle bled out on the ~26 bps round-trip cost. So this
// bot does the boring thing on purpose: it waits, flat, until the tape
// proves a drift is under way, buys it with all of its cash, and then
// rides it with a wide trailing stop, a far take-profit and a hard
// stop-loss. At most three entries, and no new entry in the last six
// hours, because a drift that starts that late has no room to pay.
//
// Entry (flat only, needs 120 bars of history):
//   - Breakout: the close prints above the highest close of the last
//     120 bars, sits above its 48-bar average, and the last hour is up
//     more than 0.4%.
//   - Dip recovery: price is still at least 1.2% under that 120-bar
//     high, but the close has just climbed back above its 12-bar
//     average while staying above the 48-bar average, and the last
//     30 minutes are up more than 0.2%.
//   - Trend follow: the close is above the 48-bar average, the 12-bar
//     average is above the 48-bar average, and the last hour is up
//     more than 0.4%.
// Exit (once in, first trigger wins):
//   - Trailing stop: the close falls 1.5% below the best close seen
//     since the entry filled.
//   - Take profit: the close is 5% above the filled entry price.
//   - Stop loss: the close is 2% below the filled entry price.
// After an exit the bot waits 30 bars before it may enter again, so
// one choppy patch cannot flip it in and out.
//
// Everything is computed from the closes the harness sends, in raw
// integer price units, with plain exponential averages. No clock, no
// randomness, no files, no network: the same bars always give the
// same orders.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// How far back the "recent high" for the breakout / dip rules looks.
const LOOKBACK_BARS = 120;
// Bars that must pass after an exit before a fresh entry is allowed.
const REENTRY_COOLDOWN_BARS = 30;
// No entry may be decided on or after this batch: a drift that starts
// in the last six hours has no room to outrun its round-trip cost.
const LAST_ENTRY_BAR = 1080;
// At most this many entries in the whole window.
const MAX_ENTRIES = 3;

// Entry filters, as fractions of price.
const HOUR_RETURN_MIN = 0.004; // last 60 closes up more than 0.4%
const HALF_HOUR_RETURN_MIN = 0.002; // last 30 closes up more than 0.2%
const DIP_DEPTH_MIN = 0.012; // dip entries need >= 1.2% under the high

// Exit rules, as fractions of price.
const TRAIL_FRACTION = 0.015; // 1.5% under the best close since entry
const TAKE_PROFIT = 0.05; // close 5% above the filled entry price
const STOP_LOSS = 0.02; // close 2% below the filled entry price

// Slippage allowance on every order, in basis points. A fill moves
// about 2 bps of modelled slippage plus its own pool impact (roughly
// 14 bps at full size on this pool), and one-minute opens rarely gap
// more than a few tenths of a percent from the last close, so 200 bps
// is roomy without ever letting a wild fill through.
const MAX_SLIPPAGE_BPS = 200;

interface Ride {
  // Filled entry price, in raw price units (price_scale of the symbol).
  entryPrice: number;
  // Best close seen since the entry filled, same units.
  peakClose: number;
  // False until the entry price has been corrected from the fill the
  // harness reports (cost / qty), instead of the decision close.
  settled: boolean;
}

const closes: number[] = [];
let emaFast = 0;
let emaSlow = 0;
// The close and the fast average as they stood one bar ago, so a
// cross back above the fast average can be recognised cleanly.
let prevClose = 0;
let prevEmaFast = 0;
let entries = 0;
let lastExitBar = -1000000000;
let ride: Ride | null = null;

function emaUpdate(previous: number, price: number, span: number): number {
  const alpha = 2 / (span + 1);
  return previous + alpha * (price - previous);
}

function highestCloseOf(window: number): number {
  let high = -Infinity;
  const start = Math.max(0, closes.length - window);
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > high) high = closes[i]!;
  }
  return high;
}

function closeReturnBack(barsBack: number): number {
  if (closes.length <= barsBack) return 0;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - barsBack]!;
  return now / then - 1;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;

    // Fold this bar's close into the averages and the history first,
    // so every decision below sees the bar that just closed. The
    // previous bar's values are kept before the update, for the
    // dip-recovery cross check.
    prevClose = closes.length === 0 ? close : closes[closes.length - 1]!;
    prevEmaFast = emaFast;
    if (closes.length === 0) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast = emaUpdate(emaFast, close, 12);
      emaSlow = emaUpdate(emaSlow, close, 48);
    }
    closes.push(close);

    // --- In a ride: check the exits against this close. ---
    if (heldQty > 0n && ride !== null) {
      if (!ride.settled) {
        // The buy has filled: replace the decision close with the
        // real filled price from the position cost the harness sends.
        const cost = Number(held!.cost);
        const qty = Number(heldQty);
        const symbol = state.symbols.get(SYMBOL)!;
        const filled =
          (cost * 10 ** (symbol.qty_scale + symbol.price_scale)) /
          (qty * 10 ** state.hello.capital.quote_scale);
        if (Number.isFinite(filled) && filled > 0) {
          ride.entryPrice = filled;
        }
        ride.peakClose = Math.max(ride.entryPrice, close);
        ride.settled = true;
      }
      const gain = close / ride.entryPrice - 1;
      const trailedOff = close <= ride.peakClose * (1 - TRAIL_FRACTION);
      const tookProfit = gain >= TAKE_PROFIT;
      const stoppedOut = gain <= -STOP_LOSS;
      if (trailedOff || tookProfit || stoppedOut) {
        lastExitBar = state.seq;
        ride = null;
        return [
          {
            side: "sell",
            symbol: SYMBOL,
            qty: heldQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // --- Flat: look for a drift worth buying. ---
    if (heldQty === 0n && ride === null) {
      if (
        entries >= MAX_ENTRIES ||
        closes.length < LOOKBACK_BARS ||
        state.seq >= LAST_ENTRY_BAR ||
        state.seq - lastExitBar < REENTRY_COOLDOWN_BARS ||
        state.cash <= 0n
      ) {
        return [];
      }
      const recentHigh = highestCloseOf(LOOKBACK_BARS);
      const hourReturn = closeReturnBack(60);
      const halfHourReturn = closeReturnBack(30);
      const aboveSlow = close > emaSlow;
      const averagesAligned = emaFast > emaSlow;

      const breakout =
        close > recentHigh && aboveSlow && hourReturn > HOUR_RETURN_MIN;
      const dipRecovery =
        recentHigh / close - 1 >= DIP_DEPTH_MIN &&
        prevClose <= prevEmaFast &&
        close > emaFast &&
        aboveSlow &&
        halfHourReturn > HALF_HOUR_RETURN_MIN;
      const trendFollow =
        aboveSlow && averagesAligned && hourReturn > HOUR_RETURN_MIN;

      if (breakout || dipRecovery || trendFollow) {
        entries += 1;
        // The entry price is learned from the fill reported on the
        // next batch (cost / qty in the position the harness sends).
        // Until then, seed the ride from this close; onBatch corrects
        // it as soon as the position appears.
        ride = { entryPrice: close, peakClose: close, settled: false };
        return [
          {
            side: "buy",
            symbol: SYMBOL,
            notional_quote_units: state.cash,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // Position exists but the ride record is missing (for example the
    // first batch after the buy filled): rebuild it from the cost the
    // harness reports, so the exits still work from the real price.
    if (heldQty > 0n && ride === null) {
      const cost = Number(held!.cost);
      const qty = Number(heldQty);
      const symbol = state.symbols.get(SYMBOL)!;
      const entryPrice =
        (cost * 10 ** (symbol.qty_scale + symbol.price_scale)) /
        (qty * 10 ** state.hello.capital.quote_scale);
      ride = {
        entryPrice,
        peakClose: Math.max(entryPrice, close),
        settled: true,
      };
    }
    return [];
  },
});
