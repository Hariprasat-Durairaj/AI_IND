import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { analyse, backtest, trackingDeviation } from "../src/analysis.ts";
import { computePlan, parsePlan } from "../src/plan.ts";
import { round } from "../src/round.ts";
import { parseSymbols } from "../src/universe.ts";
import { parseChart } from "../src/yahoo.ts";

const golden = JSON.parse(readFileSync(new URL("./golden.json", import.meta.url), "utf8"));
const chart = (timestamp: number[], quote: object) => ({ chart: { result: [{ timestamp, indicators: { quote: [quote] } }] } });
const bars = (key: string) => parseChart(chart(golden.bars[key].timestamp, golden.bars[key].quote), "1d");

function assertSubset(expected: Record<string, unknown>, actual: Record<string, unknown>) {
  for (const key of Object.keys(actual)) assert.deepEqual(actual[key], expected[key], key);
}

test("scanner matches the Python app", () => {
  for (const [symbol, expected] of Object.entries<any>(golden.scan))
    assert.deepEqual(analyse(symbol, bars(`${symbol}.NS|6mo|1d`), "1d"), expected);
});

test("backtest matches the Python app", () => {
  for (const [symbol, expected] of Object.entries<any>(golden.backtest))
    assertSubset(expected, backtest(bars(`${symbol}.NS|6mo|1d`)));
});

test("ETF deviation matches the Python app", () => {
  const actual = trackingDeviation("ITBEES", "^CNXIT", bars("ITBEES.NS|3mo|1d"), bars("^CNXIT|3mo|1d"), 10);
  assert.deepEqual(actual, golden.etf);
});

test("position sizing matches the Python app", () => {
  for (const [input, expected] of golden.plans) assert.deepEqual(computePlan(parsePlan(input)), expected);
});

test("risk above 2% is rejected", () => {
  assert.throws(() => parsePlan({ symbol: "A", entry: 100, stop: 98, risk_pct: 3 }));
});

test("bars with missing prices are dropped, not filled", () => {
  const data = chart([1, 2], { open: [1, null], high: [1, 2], low: [1, 2], close: [1, 2], volume: [1, 2] });
  assert.equal(parseChart(data, "5m").length, 1);
});

test("a second live bar for the same day is merged", () => {
  const t = 1798083900;
  const data = chart([t, t + 600], { open: [10, 11], high: [12, 13], low: [9, 10], close: [11, 12], volume: [100, 50] });
  assert.deepEqual(parseChart(data, "1d"), [{ time: t, open: 10, high: 13, low: 9, close: 12, volume: 100 }]);
});

test("rounding matches Python round()", () => {
  assert.deepEqual([round(0.125), round(0.375), round(-0.125), round(2.675), round(1.005)], [0.12, 0.38, -0.12, 2.67, 1]);
});

test("constituent CSV handles quoted commas", () => {
  const rows = Array.from({ length: 400 }, (_, i) => `"Co, ${i}",X,S${i}`);
  assert.equal(parseSymbols(["Company Name,Industry,Symbol", ...rows].join("\r\n")).length, 400);
});

test("the zero-volume closing tick is not treated as an intraday bar", () => {
  const t = 1798106400; // 15:30 IST
  const data = chart([t - 300, t], { open: [10, 11], high: [11, 11], low: [9, 11], close: [11, 11], volume: [100, 0] });
  assert.equal(parseChart(data, "5m").length, 1);
});
