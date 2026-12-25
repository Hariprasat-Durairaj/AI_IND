import type { Candle } from "./indicators.ts";

const HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
const IST_OFFSET_SECONDS = 19800;
const CLOSE_SECONDS = (15 * 60 + 30) * 60; // NSE close, 15:30 IST

export const istDay = (time: number) => Math.floor((time + IST_OFFSET_SECONDS) / 86400);

export class MarketDataError extends Error {}

export const nseTicker = (symbol: string) => symbol.toUpperCase().replace(".NS", "") + ".NS";

/** Turns a chart response into candles. Bars with any missing price are dropped, never filled in. */
export function parseChart(data: any, interval: string): Candle[] {
  const result = data?.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  const times: number[] = result?.timestamp ?? [];
  if (!quote) return [];
  const candles: Candle[] = [];
  times.forEach((time, i) => {
    const [open, high, low, close] = [quote.open?.[i], quote.high?.[i], quote.low?.[i], quote.close?.[i]];
    if ([open, high, low, close].some((v) => typeof v !== "number")) return;
    candles.push({ time, open, high, low, close, volume: quote.volume?.[i] ?? 0 });
  });

  // After the close Yahoo appends the last price as a zero-volume 15:30 tick, which is not a bar.
  const tail = candles.at(-1);
  if (/^\d+m$/.test(interval) && tail && tail.volume === 0 && (tail.time + IST_OFFSET_SECONDS) % 86400 >= CLOSE_SECONDS) {
    candles.pop();
  }

  // Yahoo sometimes sends today's live price as a second bar for the same day.
  if (interval === "1d" && candles.length > 1) {
    const [a, b] = candles.slice(-2);
    if (istDay(a.time) === istDay(b.time)) {
      candles.splice(-2, 2, {
        time: a.time,
        open: a.open,
        high: Math.max(a.high, b.high),
        low: Math.min(a.low, b.low),
        close: b.close,
        volume: Math.max(a.volume, b.volume),
      });
    }
  }
  return candles;
}

/** Returns [] when Yahoo has no data for the ticker; throws when Yahoo cannot be reached or refuses. */
export async function fetchHistory(ticker: string, period: string, interval: string): Promise<Candle[]> {
  let failure = "";
  for (const host of HOSTS) {
    const res = await fetch(
      `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?range=${period}&interval=${interval}&includePrePost=false`,
      { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } }
    );
    if (res.ok) return parseChart(await res.json(), interval);
    await res.body?.cancel();
    if (res.status === 404) return [];
    failure = `Yahoo Finance returned HTTP ${res.status}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new MarketDataError(failure);
}
