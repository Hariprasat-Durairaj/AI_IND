import { analyse, backtest, trackingDeviation, type ScanRow, type Style } from "./analysis.ts";
import { isAuthorized } from "./auth.ts";
import { buildStep, readForecast } from "./forecast-store.ts";
import { NSE_SOURCE, dailyHistory, indexHistory } from "./nse.ts";
import { buildPicks } from "./picks.ts";
import { COSTS, InputError, computePlan, parsePlan, positive } from "./plan.ts";
import { backtestForecast, forecastPrice } from "./predict.ts";
import { round } from "./round.ts";
import { closeTrade, insertTrade, listTrades } from "./trades.ts";
import { getUniverse } from "./universe.ts";
import { MarketDataError, fetchHistory, nseTicker } from "./yahoo.ts";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  APP_USERNAME?: string;
  APP_PASSWORD?: string;
}

// Free-plan Workers allow 50 outbound requests and 10 ms of CPU per call, so a scan is served in
// pages. Callers follow next_offset until it is null. A daily symbol costs up to 4 NSE requests.
const SCAN_PAGE = { swing: 10, intraday: 20 };

// NSE publishes no intraday candles, so those still come from Yahoo.
const YAHOO_SOURCE = "Yahoo Finance chart feed (unofficial)";

const MONTHS: Record<string, number> = { "1d": 1, "5d": 1, "1mo": 1, "3mo": 3, "6mo": 6, "1y": 12, "2y": 24, "5y": 60 };

// Each index ETF and the NSE index it tracks. A free proxy for premium/discount, NOT true
// NAV: NSE/AMFI publish no free intraday iNAV feed. Includes dividend and tracking-error drift.
const ETF_INDEX_MAP: Record<string, string> = {
  NIFTYBEES: "Nifty 50",
  JUNIORBEES: "Nifty Next 50",
  BANKBEES: "Nifty Bank",
  ITBEES: "Nifty IT",
  NIF100BEES: "Nifty 100",
  MID150BEES: "Nifty Midcap 150",
};

class HttpError extends Error {
  status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
  }
}

const now = () => new Date().toISOString();

function intParam(q: URLSearchParams, name: string, fallback: number, min: number): number {
  const value = q.has(name) ? Number(q.get(name)) : fallback;
  if (!Number.isInteger(value)) throw new HttpError(422, `${name} must be a whole number`);
  return Math.max(min, value);
}

async function readJson(request: Request): Promise<any> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(422, "Request body must be valid JSON");
  }
}

async function quote(symbol: string, q: URLSearchParams, db: D1Database) {
  const period = q.get("period") ?? "5d";
  const interval = q.get("interval") ?? "5m";
  if (!["1d", "5d", "1mo", "3mo", "6mo", "1y", "2y"].includes(period)) throw new HttpError(400, "Unsupported period");
  if (!["1m", "2m", "5m", "15m", "30m", "60m", "1d", "1wk"].includes(interval))
    throw new HttpError(400, "Unsupported interval");
  const daily = interval === "1d" ? await dailyHistory(db, symbol, MONTHS[period]) : null;
  let candles = daily ? daily.candles : await fetchHistory(nseTicker(symbol), period, interval);
  if (daily && period.endsWith("d")) candles = candles.slice(-parseInt(period));
  if (!candles.length) throw new HttpError(404, "No market data returned for this symbol");
  const bars = candles.slice(-300).map((c) => ({
    time: c.time,
    open: round(c.open),
    high: round(c.high),
    low: round(c.low),
    close: round(c.close),
    volume: c.volume,
  }));
  return {
    symbol: symbol.toUpperCase(),
    ticker: nseTicker(symbol),
    source: daily ? NSE_SOURCE : YAHOO_SOURCE,
    mode: daily ? "daily, NSE" : "best-effort intraday",
    warning: daily?.warnings.join(" ") || null,
    as_of: now(),
    last_bar: bars.at(-1)!.time,
    bars,
  };
}

async function scan(q: URLSearchParams, db: D1Database) {
  const style = (q.get("style") ?? "swing") as Style;
  if (!["intraday", "swing"].includes(style)) throw new HttpError(400, "style must be intraday or swing");
  const limit = intParam(q, "limit", 30, 1);
  const offset = intParam(q, "offset", 0, 0);

  let symbols = (q.get("symbols") ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase().replace(".NS", ""))
    .filter(Boolean);
  if (!symbols.length) {
    const universe = await getUniverse(db);
    if (!universe.symbols.length) throw new HttpError(503, `${universe.source}; retry later or enter custom symbols`);
    symbols = universe.symbols.slice(0, limit);
  }
  symbols = symbols.slice(0, 500);
  const page = symbols.slice(offset, offset + SCAN_PAGE[style]);

  const interval = style === "intraday" ? "5m" : "1d";
  const warnings: string[] = [];
  const failures: { symbol: string; error: string }[] = [];
  const results: ScanRow[] = [];
  await Promise.all(
    page.map(async (symbol) => {
      try {
        let candles;
        if (style === "intraday") candles = await fetchHistory(nseTicker(symbol), "5d", interval);
        else {
          const daily = await dailyHistory(db, symbol, 6);
          warnings.push(...daily.warnings.map((w) => `${symbol}: ${w}`));
          candles = daily.candles;
        }
        const row = analyse(symbol, candles, interval);
        if (row) results.push(row);
      } catch (e) {
        failures.push({ symbol, error: (e as Error).message.slice(0, 160) });
      }
    })
  );
  if (page.length && failures.length === page.length) {
    throw new HttpError(502, `Market data unavailable: ${failures[0].error}`);
  }
  results.sort((a, b) => b.score - a.score || b.volume_ratio - a.volume_ratio);
  const end = offset + page.length;
  return {
    style,
    requested: symbols.length,
    scanned: page.length,
    next_offset: end < symbols.length ? end : null,
    returned: results.length,
    results,
    failures,
    source: style === "intraday" ? YAHOO_SOURCE : NSE_SOURCE,
    as_of: now(),
    universe: "NIFTY 500 when no custom symbols supplied",
    warnings,
    note: [...warnings, "Quotes may be delayed, incomplete or rate-limited. Confirm with an authorized broker feed."].join(" "),
  };
}

async function stockPicker(q: URLSearchParams, db: D1Database) {
  const scanResult = await scan(q, db);
  const capital = positive({ capital: q.has("capital") ? Number(q.get("capital")) : undefined }, "capital", 500);
  const risk_pct = positive({ risk_pct: q.has("risk_pct") ? Number(q.get("risk_pct")) : undefined }, "risk_pct", 2);
  const openTrades = (await listTrades(db)) as any[];
  return buildPicks(scanResult, openTrades, db, capital, risk_pct);
}

async function openTrade(request: Request, db: D1Database) {
  const body = await readJson(request);
  const req = parsePlan(body);
  if (body.quantity != null && (!Number.isInteger(body.quantity) || body.quantity < 1))
    throw new InputError("quantity must be a whole number of at least 1");
  if (body.notes !== undefined && typeof body.notes !== "string") throw new InputError("notes must be text");
  if (req.stop >= req.entry) throw new HttpError(400, "Stop must be below entry for long-only paper trades");
  const plan = computePlan(req);
  const quantity: number = body.quantity ?? plan.quantity;
  if (quantity < 1)
    throw new HttpError(
      400,
      "Position size is zero. With ₹500 capital and 2% risk, this setup may be too expensive or have a stop that is too wide."
    );
  if (quantity * req.entry > req.capital) throw new HttpError(400, "Quantity exceeds available paper capital");
  if (quantity * (req.entry - req.stop) > (req.capital * req.risk_pct) / 100 + 0.01)
    throw new HttpError(400, "Quantity breaches maximum risk limit");
  const id = await insertTrade(db, {
    symbol: req.symbol.toUpperCase(),
    quantity,
    entry: req.entry,
    stop: req.stop,
    target: req.target ?? plan.target,
    notes: body.notes ?? "",
  });
  return { id, status: "OPEN", quantity, message: "Paper trade recorded. No broker order was sent." };
}

async function runBacktest(symbol: string, q: URLSearchParams, db: D1Database) {
  const period = q.get("period") ?? "1y";
  if (!["3mo", "6mo", "1y", "2y", "5y"].includes(period))
    throw new HttpError(400, "period must be 3mo, 6mo, 1y, 2y or 5y");
  const { candles, warnings } = await dailyHistory(db, symbol, MONTHS[period]);
  if (candles.length < 40) throw new HttpError(404, "Not enough historical data for backtest");
  return {
    symbol: symbol.toUpperCase(),
    strategy: "EMA 9/21 long-only crossover",
    period,
    ...backtest(candles),
    source: NSE_SOURCE,
    data_through: new Date(candles.at(-1)!.time * 1000).toISOString().slice(0, 10),
    as_of: now(),
    warnings,
    caveat: [
      ...warnings,
      "Research-only close-to-close simulation; excludes slippage, costs, taxes, dividends and execution constraints. Not predictive.",
    ].join(" "),
  };
}

const FORECAST_HORIZONS = [1, 5, 10];

async function predictPrice(symbol: string, q: URLSearchParams, db: D1Database) {
  const period = q.get("period") ?? "1y";
  if (!["6mo", "1y", "2y", "5y"].includes(period)) throw new HttpError(400, "period must be 6mo, 1y, 2y or 5y");
  const confidence = intParam(q, "confidence", 80, 50);
  if (confidence >= 100) throw new HttpError(422, "confidence must be below 100");
  const { candles, warnings } = await dailyHistory(db, symbol, MONTHS[period]);
  if (candles.length < 90) throw new HttpError(404, "Not enough historical data for a forecast (need at least 90 sessions)");

  const forecast = forecastPrice(candles, FORECAST_HORIZONS, confidence);
  forecast.last_date = new Date(candles.at(-1)!.time * 1000).toISOString().slice(0, 10);
  const accuracy = FORECAST_HORIZONS.map((h) => backtestForecast(candles, h, confidence)).filter((a) => a !== null);

  return {
    symbol: symbol.toUpperCase(),
    source: NSE_SOURCE,
    method: "Random walk with drift: trailing 60-session mean daily return and volatility, projected forward and widened by the square root of time.",
    period,
    as_of: now(),
    ...forecast,
    accuracy,
    warnings,
    caveat: [
      ...warnings,
      "Educational projection of past price behaviour only. It ignores news, earnings, corporate actions and market-wide events, cannot foresee them, and is not investment advice. The accuracy figures show how this same method has fared on this stock's own history, not a guarantee for the future. No order can be placed from this feature.",
    ].join(" "),
  };
}

async function etfPremiumDiscount(q: URLSearchParams, db: D1Database) {
  const window = intParam(q, "window", 10, 2);
  const failures: { symbol: string; error: string }[] = [];
  const rows = await Promise.all(
    Object.entries(ETF_INDEX_MAP).map(async ([symbol, benchmark]) => {
      try {
        // Closing prices only: both sides must be from the same published sessions.
        const [{ candles: etf, warnings }, index] = await Promise.all([
          dailyHistory(db, symbol, 3, false),
          indexHistory(benchmark, 3),
        ]);
        const row = trackingDeviation(symbol, benchmark, etf, index, window);
        if (row && warnings.length) return { ...row, warnings };
        if (!row) failures.push({ symbol, error: `Not enough overlapping price history with ${benchmark}` });
        return row;
      } catch (e) {
        failures.push({ symbol, error: (e as Error).message });
        return null;
      }
    })
  );
  const ranked = rows.filter((r) => r !== null).sort((a, b) => a.tracking_zscore - b.tracking_zscore);
  return {
    as_of: now(),
    source: "NSE bhavcopy and NSE index history",
    window_days: window,
    universe: Object.keys(ETF_INDEX_MAP),
    returned: ranked.length,
    ranked_cheap_to_rich: ranked,
    failures,
    strategy:
      "Long lowest z-score decile (ETF price below its own recent average relative to benchmark), avoid/short highest decile; rebalance periodically.",
    caveat:
      "Proxy signal only: ETF price vs its own benchmark index, not true NAV. Mean-reversion in a 60-day NIFTYBEES/BANKBEES/ITBEES backtest showed positive but inconsistent abnormal returns versus buy-and-hold; not predictive, not investment advice, excludes costs and slippage.",
  };
}

async function route(request: Request, env: Env): Promise<unknown> {
  const { pathname, searchParams: q } = new URL(request.url);
  const endpoint = `${request.method} ${pathname}`;
  switch (endpoint) {
    case "GET /api/health":
      return { status: "ok", app: "India Trader AI", mode: "paper_only", time: now(), market_timezone: "Asia/Kolkata" };
    case "GET /api/config":
      return {
        market: "NSE",
        universe: "NIFTY 500",
        capital_inr: 500,
        risk_pct: 2,
        risk_inr: 10,
        mode: "paper_only",
        timezone: "Asia/Kolkata",
        data_provider: NSE_SOURCE,
        intraday_provider: YAHOO_SOURCE,
        cost_assumptions: COSTS,
      };
    case "GET /api/universe": {
      const { symbols, source } = await getUniverse(env.DB);
      return { count: symbols.length, symbols, source, as_of: now() };
    }
    case "GET /api/scan":
      return scan(q, env.DB);
    case "GET /api/picks":
      return stockPicker(q, env.DB);
    case "POST /api/plan": {
      const req = parsePlan(await readJson(request));
      if (req.stop >= req.entry) throw new HttpError(400, "For a long-only BUY plan, stop must be below entry");
      return computePlan(req);
    }
    case "GET /api/forecast":
      return readForecast(env.DB);
    case "POST /api/forecast/build":
      return buildStep(env.DB);
    case "GET /api/trades":
      return { trades: await listTrades(env.DB), as_of: now() };
    case "POST /api/trades":
      return openTrade(request, env.DB);
    case "GET /api/etf/premium-discount":
      return etfPremiumDiscount(q, env.DB);
  }

  const withParam = endpoint.match(/^(GET \/api\/quote|GET \/api\/backtest|GET \/api\/predict)\/([^/]+)$/);
  if (withParam) {
    let symbol: string;
    try {
      symbol = decodeURIComponent(withParam[2]);
    } catch {
      throw new HttpError(400, "Invalid symbol");
    }
    if (withParam[1].endsWith("quote")) return quote(symbol, q, env.DB);
    if (withParam[1].endsWith("backtest")) return runBacktest(symbol, q, env.DB);
    return predictPrice(symbol, q, env.DB);
  }
  const closing = endpoint.match(/^POST \/api\/trades\/(\d+)\/close$/);
  if (closing) {
    const id = Number(closing[1]);
    const pnl = await closeTrade(env.DB, id, positive(await readJson(request), "exit"));
    if (pnl === null) throw new HttpError(404, "Open paper trade not found");
    return {
      id,
      status: "CLOSED",
      gross_pnl: pnl,
      message: "Paper trade closed; estimated charges not deducted from displayed gross P&L.",
    };
  }
  throw new HttpError(404, "Not Found");
}

export default {
  async fetch(request, env): Promise<Response> {
    if (!env.APP_USERNAME || !env.APP_PASSWORD) {
      return Response.json({ detail: "Login is not configured. Set the APP_USERNAME and APP_PASSWORD secrets." }, { status: 503 });
    }
    if (!(await isAuthorized(request, env.APP_USERNAME, env.APP_PASSWORD))) {
      return Response.json(
        { detail: "Invalid application credentials" },
        { status: 401, headers: { "WWW-Authenticate": 'Basic realm="India Trader AI"' } }
      );
    }
    if (!new URL(request.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return Response.json(await route(request, env));
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ detail: e.message }, { status: e.status });
      if (e instanceof InputError) return Response.json({ detail: e.message }, { status: 422 });
      if (e instanceof MarketDataError)
        return Response.json({ detail: `Market data unavailable: ${e.message}` }, { status: 502 });
      console.error(e);
      return Response.json({ detail: "Internal server error" }, { status: 500 });
    }
  },
  // Each evening run adds a few more stocks until the day's forecast is complete (see wrangler.jsonc).
  async scheduled(_event, env): Promise<void> {
    const step = await buildStep(env.DB);
    if (step.failures.length) console.warn(`forecast ${step.date}: ${step.failures.join("; ")}`);
  },
} satisfies ExportedHandler<Env>;
