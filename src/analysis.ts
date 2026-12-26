import { atr14, ema, rollingMean, rollingStd, rsi14, type Candle } from "./indicators.ts";
import { round } from "./round.ts";
import { istDay } from "./yahoo.ts";

export type Style = "intraday" | "swing";

function istIso(time: number, dailyBar: boolean): string {
  const seconds = dailyBar ? istDay(time) * 86400 : time + 19800;
  return new Date(seconds * 1000).toISOString().slice(0, 19) + "+05:30";
}

export function analyse(symbol: string, d: Candle[], interval: string) {
  if (d.length < 30) return null;
  const closes = d.map((c) => c.close);
  const e9 = ema(closes, 9).at(-1)!;
  const e21 = ema(closes, 21).at(-1)!;
  const last = d.at(-1)!;
  const price = last.close;
  const r = rsi14(closes).at(-1) ?? 50;
  const a = atr14(d).at(-1) ?? price * 0.015;
  const avgVolume = rollingMean(d.map((c) => c.volume), 20).at(-1);
  const vr = avgVolume ? last.volume / avgVolume : 0;
  const recentHigh = Math.max(...d.slice(-21, -1).map((c) => c.high));
  const trend = e9 > e21;
  const breakout = price > recentHigh;

  const signals = {
    trend: trend,
    breakout: breakout,
    rsi: r >= 52 && r <= 70,
    volume: vr >= 1.1,
    above_ema9: price > e9,
  };
  const bullish_signal_count = Object.values(signals).filter(Boolean).length;
  const score =
    (trend ? 30 : 0) +
    (breakout ? 25 : 0) +
    (r >= 52 && r <= 70 ? 20 : r >= 45 && r < 52 ? 8 : 0) +
    (vr >= 1.5 ? 15 : vr >= 1.1 ? 7 : 0) +
    (price > e9 ? 10 : 0);
  const setup = breakout
    ? "Breakout"
    : trend && r >= 52 && r <= 70
      ? "Trend continuation"
      : r < 35
        ? "Oversold bounce watch"
        : "Watchlist";

  return {
    symbol,
    price: round(price),
    change_pct: round((price / d.at(-2)!.close - 1) * 100),
    rsi: round(r, 1),
    atr: round(a),
    volume_ratio: round(vr),
    score,
    signals,
    bullish_signal_count,
    setup,
    signal: score >= 55 && trend ? "BUY" : "WATCH",
    ema9: round(e9),
    ema21: round(e21),
    bar_time: istIso(last.time, interval === "1d"),
    interval,
  };
}

export type ScanRow = NonNullable<ReturnType<typeof analyse>>;

export function backtest(d: Candle[]) {
  const closes = d.map((c) => c.close);
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const long = closes.map((_, i) => e9[i] > e21[i]);
  let signals = 0;
  let profitableDays = 0;
  let equity = 1;
  let peak = 1;
  let drawdown = 0;
  const signalDates: { date: string; reason: string }[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (long[i] && !long[i - 1]) {
      signals++;
      signalDates.push({
        date: istIso(d[i].time, true).slice(0, 10),
        reason: `EMA9 (₹${round(e9[i])}) crossed above EMA21 (₹${round(e21[i])}) at close ₹${round(closes[i])}, turning the trend bullish.`,
      });
    }
    // Yesterday's signal earns today's return, so the test never looks ahead.
    const ret = long[i - 1] ? closes[i] / closes[i - 1] - 1 : 0;
    if (ret > 0) profitableDays++;
    equity *= 1 + ret;
    peak = Math.max(peak, equity);
    drawdown = Math.min(drawdown, equity / peak - 1);
  }
  return {
    bars: d.length,
    signals,
    signal_dates: signalDates,
    strategy_return_pct: round((equity - 1) * 100),
    buy_hold_return_pct: round((closes.at(-1)! / closes[0] - 1) * 100),
    max_drawdown_pct: round(drawdown * 100),
    profitable_days: profitableDays,
  };
}

export function trackingDeviation(symbol: string, benchmark: string, etf: Candle[], index: Candle[], window: number) {
  const indexClose = new Map(index.map((c) => [istDay(c.time), c.close]));
  const merged = etf
    .filter((c) => indexClose.has(istDay(c.time)))
    .map((c) => ({ etf: c.close, index: indexClose.get(istDay(c.time))! }));
  if (merged.length < window + 2) return null;

  const ratio = merged.map((m) => m.etf / m.index);
  const means = rollingMean(ratio, window);
  const stds = rollingStd(ratio, window);
  const z = ratio.map((v, i) => (means[i] === null || !stds[i] ? null : (v - means[i]!) / stds[i]!));
  const lastZ = z.at(-1) ?? null;
  if (lastZ === null) return null;

  let persisted = 0;
  for (const v of [...z].reverse()) {
    if (v === null || v > 0 !== lastZ > 0) break;
    persisted++;
  }
  return {
    symbol,
    benchmark,
    last_etf_close: round(merged.at(-1)!.etf),
    tracking_zscore: round(lastZ),
    deviation_pct: round((ratio.at(-1)! / means.at(-1)! - 1) * 100, 3),
    persisted_days: persisted,
    signal:
      lastZ <= -1 ? "LONG (cheap vs benchmark)" : lastZ >= 1 ? "SHORT/AVOID (rich vs benchmark)" : "NEUTRAL",
  };
}
