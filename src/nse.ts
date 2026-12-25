import type { Candle } from "./indicators.ts";
import { MarketDataError, istDay } from "./yahoo.ts";

// NSE's public MCP servers. No key; each tool call is a single stateless JSON-RPC request.
const FEEDS = {
  history: "https://mcp.nseindia.in/bhavcopy/cm/mcp",
  live: "https://mcp.nseindia.in/cmmkt/mcp",
};

export const NSE_SOURCE = "NSE bhavcopy (split/bonus adjusted) and NSE live quote (1-3 min delay)";

export async function callTool(feed: keyof typeof FEEDS, name: string, args: object): Promise<any> {
  let res: Response;
  try {
    res = await fetch(FEEDS[feed], {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new MarketDataError(`NSE feed did not respond: ${(e as Error).message}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new MarketDataError(`NSE feed returned HTTP ${res.status}`);
  }
  try {
    const body: any = await res.json();
    if (body.error || body.result?.isError) throw new Error(body.error?.message ?? body.result.content?.[0]?.text);
    return JSON.parse(body.result.content[0].text);
  } catch (e) {
    throw new MarketDataError(`NSE ${name} failed: ${String((e as Error).message).slice(0, 120)}`);
  }
}

/** A trading date as the 09:15 IST market open, in epoch seconds. */
const openTime = (date: string) => Date.parse(`${date.slice(0, 10)}T03:45:00Z`) / 1000;

export const istDate = (ms = Date.now()) => new Date(ms + 19800_000).toISOString().slice(0, 10);

export function monthsBefore(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m - months, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 - months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

function toCandle(row: any, date: string, close: number): Candle | null {
  const candle = { time: openTime(date), open: row.open, high: row.high, low: row.low, close, volume: row.volume ?? 0 };
  return [candle.open, candle.high, candle.low, candle.close].every((v) => typeof v === "number" && v > 0) ? candle : null;
}

// The same symbol can carry warrants or debt under other series; only share rows are prices of the stock.
const EQUITY_SERIES = new Set(["EQ", "BE", "BZ", "SM", "ST"]);

export const isEquity = (row: { series?: string }) => !row.series || EQUITY_SERIES.has(row.series);

/** Joins history chunks (newest or oldest first), one bar per date, in date order. */
export function mergeRows(chunks: any[][]): Candle[] {
  const byDate = new Map<string, Candle>();
  for (const row of chunks.flat().filter(isEquity)) {
    const candle = toCandle(row, row.date, row.close);
    if (candle) byDate.set(row.date, candle);
  }
  return [...byDate.values()].sort((a, b) => a.time - b.time);
}

/** Adds the live quote as a bar only when it is from a later session than the last published one. */
export function withLiveBar(candles: Candle[], stock: any): Candle[] {
  const stamp: string = stock?.latestTimestamp ?? "";
  const last = candles.at(-1);
  if (!last || !stamp || !isEquity(stock) || istDay(openTime(stamp)) <= istDay(last.time)) return candles;
  const bar = toCandle(
    { open: stock.openPrice, high: stock.highPrice, low: stock.lowPrice, volume: stock.volume },
    stamp,
    stock.lastTradedPrice
  );
  return bar ? [...candles, bar] : candles;
}

export interface CorporateAction {
  exDate: string;
  actionType: string;
  adjustmentFactor?: number;
  purpose?: string;
}

/** Problems in a series that the reader should know about. */
export function seriesWarnings(candles: Candle[], rows: any[], actions: CorporateAction[]): string[] {
  const warnings: string[] = [];
  const have = new Set(candles.map((c) => istDay(c.time)));
  const missing = new Set(
    rows.filter((r) => !isEquity(r) && !have.has(istDay(openTime(r.date)))).map((r) => r.date)
  ).size;
  if (missing) warnings.push(`NSE's feed has no share price for ${missing} sessions in this period.`);
  for (const a of actions) {
    const day = istDay(openTime(a.exDate));
    if (/demerger/i.test(a.purpose ?? "") && candles.length && day > istDay(candles[0].time) && day <= istDay(candles.at(-1)!.time))
      warnings.push(`Prices are not adjusted for the demerger on ${a.exDate}.`);
  }
  return warnings;
}

/** Restates prices before each split or bonus ex-date in today's share terms. */
export function adjust(candles: Candle[], actions: CorporateAction[]): Candle[] {
  const unique = new Map(
    actions
      .filter((a) => (a.actionType === "SPLIT" || a.actionType === "BONUS") && a.adjustmentFactor! > 0)
      .map((a) => [`${a.exDate}|${a.actionType}`, a])
  );
  return candles.map((c) => {
    let f = 1;
    for (const a of unique.values()) if (istDay(c.time) < istDay(openTime(a.exDate))) f *= a.adjustmentFactor!;
    if (f === 1) return c;
    return {
      time: c.time,
      open: c.open * f,
      high: c.high * f,
      low: c.low * f,
      close: c.close * f,
      volume: Math.round(c.volume / f),
    };
  });
}

/** Cached in D1 for the day. Without a list, prices are not used, because they may be unadjusted. */
async function corporateActions(db: D1Database, symbol: string): Promise<CorporateAction[]> {
  const today = istDate();
  await db
    .prepare("CREATE TABLE IF NOT EXISTS actions_cache (symbol TEXT PRIMARY KEY, actions TEXT NOT NULL, day TEXT NOT NULL)")
    .run();
  const cached = await db
    .prepare("SELECT actions, day FROM actions_cache WHERE symbol = ?")
    .bind(symbol)
    .first<{ actions: string; day: string }>();
  if (cached?.day === today) return JSON.parse(cached.actions);
  try {
    const data = await callTool("history", "get_corporate_actions", {
      symbol,
      fromDate: monthsBefore(today, 63),
      toDate: today,
    });
    if (data.error || data.warning || !Array.isArray(data.actions))
      throw new MarketDataError(`NSE corporate actions unavailable: ${data.error ?? data.warning ?? "no list returned"}`);
    await db
      .prepare("INSERT OR REPLACE INTO actions_cache (symbol, actions, day) VALUES (?, ?, ?)")
      .bind(symbol, JSON.stringify(data.actions), today)
      .run();
    return data.actions;
  } catch (e) {
    if (cached) return JSON.parse(cached.actions);
    throw e;
  }
}

/**
 * Daily bars from the published bhavcopy, plus today's live quote when asked. Returns [] for a
 * symbol NSE does not know. `warnings` lists anything missing or unadjusted.
 */
export async function dailyHistory(db: D1Database, ticker: string, months: number, live = true) {
  const symbol = ticker.toUpperCase().replace(/\.NS$/, "");
  const today = istDate();
  const chunks = await Promise.all(
    Array.from({ length: Math.ceil(months / 3) }, async (_, i) => {
      const data = await callTool("history", "get_stock_history", {
        symbol,
        months: Math.min(3, months - 3 * i),
        endDate: i === 0 ? today : monthsBefore(today, 3 * i),
      });
      if (data.data) return data.data as any[];
      // An unknown symbol, or a window from before the stock was listed.
      if (/not found|no data/i.test(data.error ?? "")) return [];
      throw new MarketDataError(`NSE history failed: ${data.error ?? "no rows returned"}`);
    })
  );
  let candles = mergeRows(chunks);
  let liveError: string | null = null;
  if (!candles.length) return { candles, warnings: [] as string[] };
  if (live && istDay(candles.at(-1)!.time) < istDay(openTime(today))) {
    try {
      candles = withLiveBar(candles, (await callTool("live", "cm_get_stock_quote", { symbol })).stock);
    } catch (e) {
      liveError = (e as Error).message;
    }
  }
  const actions = await corporateActions(db, symbol);
  const adjusted = adjust(candles, actions);
  const warnings = seriesWarnings(adjusted, chunks.flat(), actions);
  if (liveError) warnings.unshift(`Today's live quote is missing: ${liveError}`);
  return { candles: adjusted, warnings };
}

export async function indexHistory(indexName: string, months: number): Promise<Candle[]> {
  const data = await callTool("history", "get_index_history", { indexName, months, endDate: istDate() });
  if (!data.data) throw new MarketDataError(`NSE index history failed: ${data.error ?? "no rows returned"}`);
  return mergeRows([data.data.map((r: any) => ({ ...r, open: r.close, high: r.close, low: r.close }))]);
}
