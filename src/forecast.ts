import type { Candle } from "./indicators.ts";
import { atr14, rollingMean } from "./indicators.ts";
import { round } from "./round.ts";
import { istDay } from "./yahoo.ts";

/**
 * Logistic-regression weights for "next session's return is in the top tenth of the NIFTY 500",
 * fitted on 2023-2025. The two inputs are each day's percentile ranks, centred on zero.
 */
export const WEIGHTS = { range: 1.561, volume: 0.581 };
export const PICKS = 10;

export interface Row {
  date: string;
  prev_date: string;
  symbol: string;
  close: number;
  /** 14-day average true range as a share of price. Null when there is too little history. */
  range: number | null;
  volume: number | null;
  ret: number;
  open_to_close: number;
}

const dateOf = (c: Candle) => new Date(istDay(c.time) * 86400_000).toISOString().slice(0, 10);

/** One row per bar from the second onwards, using only that bar and the ones before it. */
export function features(symbol: string, candles: Candle[]): Row[] {
  const ranges = atr14(candles);
  const average = rollingMean(candles.map((c) => c.volume), 20);
  return candles.slice(1).map((c, j) => {
    const i = j + 1;
    const ready = average[i] !== null && ranges[i] !== null;
    return {
      date: dateOf(c),
      prev_date: dateOf(candles[j]),
      symbol,
      close: c.close,
      range: ready ? ranges[i]! / c.close : null,
      volume: ready ? Math.log((c.volume + 1) / (average[i]! + 1)) : null,
      ret: c.close / candles[j].close - 1,
      open_to_close: c.close / c.open - 1,
    };
  });
}

/** Percentile rank (0 to 1], ties sharing their average rank. */
export function percentRanks(values: number[]): number[] {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(values.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j < order.length && order[j][0] === order[i][0]) j++;
    for (let k = i; k < j; k++) out[order[k][1]] = (i + 1 + j) / 2 / values.length;
    i = j;
  }
  return out;
}

export function pickTop(rows: Row[], count = PICKS): Row[] {
  const usable = rows.filter((r) => r.range !== null && r.volume !== null);
  const range = percentRanks(usable.map((r) => r.range!));
  const volume = percentRanks(usable.map((r) => r.volume!));
  return usable
    .map((row, i) => ({ row, score: WEIGHTS.range * (range[i] - 0.5) + WEIGHTS.volume * (volume[i] - 0.5) }))
    .sort((a, b) => b.score - a.score || a.row.symbol.localeCompare(b.row.symbol))
    .slice(0, count)
    .map((x) => x.row);
}

export interface Session {
  date: string;
  picks: Row[];
  /** Every stock's row for the following session. */
  next: Row[];
}

/** How the picks actually did in the session after they were made, next to all stocks. */
export function score(sessions: Session[]) {
  const t = { picks: 0, top10: 0, topTenth: 0, bottomTenth: 0, up: 0, ret: 0, oc: 0, all: 0, allUp: 0, allRet: 0, allOc: 0, chance: 0 };
  let scored = 0;
  for (const session of sessions) {
    const bySymbol = new Map(session.next.map((r) => [r.symbol, r]));
    const sorted = session.next.map((r) => r.ret).sort((a, b) => b - a);
    const n = sorted.length;
    if (!n) continue;
    scored++;
    for (const r of session.next) {
      t.all++;
      t.allUp += r.ret > 0 ? 1 : 0;
      t.allRet += r.ret;
      t.allOc += r.open_to_close;
    }
    for (const pick of session.picks) {
      const after = bySymbol.get(pick.symbol);
      if (!after) continue;
      const above = sorted.filter((v) => v > after.ret).length;
      t.picks++;
      t.chance += 10 / n;
      t.top10 += above < 10 ? 1 : 0;
      t.topTenth += above < n * 0.1 ? 1 : 0;
      t.bottomTenth += above >= n * 0.9 ? 1 : 0;
      t.up += after.ret > 0 ? 1 : 0;
      t.ret += after.ret;
      t.oc += after.open_to_close;
    }
  }
  if (!t.picks) return null;
  const pct = (part: number, whole: number) => round((100 * part) / whole, 2);
  return {
    sessions: scored,
    picks: t.picks,
    in_top10_pct: pct(t.top10, t.picks),
    chance_top10_pct: pct(t.chance, t.picks),
    in_top_tenth_pct: pct(t.topTenth, t.picks),
    in_bottom_tenth_pct: pct(t.bottomTenth, t.picks),
    rose_pct: pct(t.up, t.picks),
    rose_all_pct: pct(t.allUp, t.all),
    avg_return_pct: round((100 * t.ret) / t.picks, 3),
    avg_return_all_pct: round((100 * t.allRet) / t.all, 3),
    avg_open_to_close_pct: round((100 * t.oc) / t.picks, 3),
    avg_open_to_close_all_pct: round((100 * t.allOc) / t.all, 3),
  };
}

type Score = NonNullable<ReturnType<typeof score>>;

/** Joins one-session results. Every session has the same number of picks, so a plain average holds. */
export function combine(results: Score[]): Score | null {
  if (!results.length) return null;
  const out = { ...results[0] };
  for (const key of Object.keys(out) as (keyof Score)[]) {
    const total = results.reduce((sum, r) => sum + r[key], 0);
    out[key] = key === "sessions" || key === "picks" ? total : round(total / results.length, 3);
  }
  return out;
}
