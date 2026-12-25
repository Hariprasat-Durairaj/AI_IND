import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, features, percentRanks, pickTop, score, type Row } from "../src/forecast.ts";

const day = (i: number) => Date.parse(`2026-03-01T03:45:00Z`) / 1000 + i * 86400;
const candles = Array.from({ length: 30 }, (_, i) => ({ time: day(i), open: 100 + i, high: 103 + i, low: 99 + i, close: 101 + i, volume: 1000 }));
const row = (symbol: string, ret: number, range = 0.02): Row => ({ date: "d", prev_date: "c", symbol, close: 10, range, volume: 0, ret, open_to_close: ret });

test("features use no later bar", () => {
  assert.deepEqual(features("A", candles).slice(0, 25), features("A", candles.slice(0, 26)));
  assert.equal(features("A", candles)[0].range, null);
});

test("ties share a rank", () => {
  assert.deepEqual(percentRanks([3, 1, 3, 2]), [0.875, 0.25, 0.875, 0.5]);
});

test("the widest-swinging stocks are picked first", () => {
  assert.deepEqual(pickTop([row("A", 0, 0.01), row("B", 0, 0.09), row("C", 0, 0.05)], 2).map((r) => r.symbol), ["B", "C"]);
});

test("picks are scored against all stocks in the next session", () => {
  const next = Array.from({ length: 100 }, (_, i) => row(`S${i}`, (i - 50) / 1000));
  const result = score([{ date: "d", picks: [next[99], next[0]], next }])!;
  assert.deepEqual([result.in_top10_pct, result.in_top_tenth_pct, result.in_bottom_tenth_pct, result.rose_pct], [50, 50, 50, 50]);
  assert.equal(combine([result, result])!.sessions, 2);
  assert.equal(combine([]), null);
});
