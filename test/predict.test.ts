import assert from "node:assert/strict";
import { test } from "node:test";
import { backtestForecast, forecastPrice } from "../src/predict.ts";

const day = (i: number) => Date.parse(`2024-01-01T03:45:00Z`) / 1000 + i * 86400;

/** A steady 0.1%/day uptrend with small noise, so drift and volatility are both well-defined. */
function makeCandles(n: number): { time: number; open: number; high: number; low: number; close: number; volume: number }[] {
  const out = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    price *= 1.001 * (1 + (i % 7 === 0 ? 0.004 : -0.0007));
    out.push({ time: day(i), open: price, high: price * 1.01, low: price * 0.99, close: price, volume: 1000 });
  }
  return out;
}

test("an uptrend forecasts a higher median further out, with a wider band", () => {
  const f = forecastPrice(makeCandles(120), [1, 5, 10], 80);
  assert.ok(f.bands[2].median > f.bands[0].median);
  assert.ok(f.bands[2].high - f.bands[2].low > f.bands[0].high - f.bands[0].low);
  assert.ok(f.bands.every((b) => b.low <= b.median && b.median <= b.high));
});

test("a wider confidence band is never narrower", () => {
  const candles = makeCandles(120);
  const narrow = forecastPrice(candles, [5], 50).bands[0];
  const wide = forecastPrice(candles, [5], 95).bands[0];
  assert.ok(wide.high - wide.low > narrow.high - narrow.low);
});

test("backtest reports a trial for every point with enough trailing and trailing-ahead history", () => {
  const candles = makeCandles(200);
  const acc = backtestForecast(candles, 5, 80)!;
  assert.equal(acc.trials, 200 - 61 - 5);
  assert.ok(acc.hit_rate_pct >= 0 && acc.hit_rate_pct <= 100);
  assert.ok(acc.directional_accuracy_pct >= 0 && acc.directional_accuracy_pct <= 100);
});

test("too little history yields no backtest", () => {
  assert.equal(backtestForecast(makeCandles(50), 5, 80), null);
});
