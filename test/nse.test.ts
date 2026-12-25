import assert from "node:assert/strict";
import { test } from "node:test";
import { adjust, mergeRows, monthsBefore, seriesWarnings, withLiveBar } from "../src/nse.ts";

const row = (date: string, close: number) => ({ date, open: close, high: close, low: close, close, volume: 100 });

test("history chunks join into one bar per date, oldest first", () => {
  const bars = mergeRows([[row("2024-10-28", 3), row("2024-10-29", 4)], [row("2024-10-25", 2), row("2024-10-28", 3)]]);
  assert.deepEqual(bars.map((b) => b.close), [2, 3, 4]);
});

test("prices before a bonus are restated; dividends change nothing", () => {
  const bars = adjust(mergeRows([[row("2024-10-25", 2655.7), row("2024-10-28", 1334.35)]]), [
    { exDate: "2024-10-28", actionType: "BONUS", adjustmentFactor: 0.5 },
    { exDate: "2024-10-28", actionType: "DIVIDEND", adjustmentFactor: 0.9 },
  ]);
  assert.deepEqual(bars.map((b) => [b.close, b.volume]), [[1327.85, 200], [1334.35, 100]]);
});

test("the live quote is added only for a later session", () => {
  const bars = mergeRows([[row("2026-12-24", 10)]]);
  const stock = { openPrice: 10, highPrice: 12, lowPrice: 9, lastTradedPrice: 11, volume: 5 };
  assert.equal(withLiveBar(bars, { ...stock, latestTimestamp: "2026-12-24 16:00:28" }).length, 1);
  assert.equal(withLiveBar(bars, { ...stock, latestTimestamp: "2026-12-28 09:20:00" }).at(-1)!.close, 11);
  assert.equal(withLiveBar(bars, { ...stock, lowPrice: 0, latestTimestamp: "2026-12-28 09:20:00" }).length, 1);
});

test("warrant rows are left out and reported; demergers are flagged", () => {
  const rows = [row("2023-07-17", 800), { ...row("2023-07-18", 315), series: "W3" }, row("2023-07-21", 810)];
  const bars = mergeRows([rows]);
  assert.deepEqual(bars.map((b) => b.close), [800, 810]);
  const warnings = seriesWarnings(bars, rows, [{ exDate: "2023-07-20", actionType: "OTHER", purpose: "Demerger" }]);
  assert.equal(warnings.length, 2);
});

test("month arithmetic clamps to the end of shorter months", () => {
  assert.equal(monthsBefore("2026-05-31", 3), "2026-02-28");
  assert.equal(monthsBefore("2026-01-15", 3), "2025-10-15");
});
