import { backtest, type ScanRow } from "./analysis.ts";
import { dailyHistory } from "./nse.ts";
import { computePlan, type PlanInput } from "./plan.ts";
import { forecastPrice } from "./predict.ts";
import { round } from "./round.ts";

export interface ScanLike {
  style: string;
  requested: number;
  scanned: number;
  next_offset: number | null;
  returned: number;
  results: ScanRow[];
  failures: { symbol: string; error: string }[];
  source: string;
  as_of: string;
  universe: string;
  warnings: string[];
  note: string;
}

export interface OpenTradeLike {
  id: number;
  symbol: string;
  quantity: number;
  entry: number;
  stop: number;
  target: number;
  status: string;
}

// Confirming both the tested strategy and the forecast against history costs real CPU and NSE
// requests per symbol, so only the top-scoring candidates from each scan page are enriched.
const MAX_ENRICHED = 8;
const FORECAST_HORIZON = 5;

/** Entry/stop/target plan for one scanner row, sized for the standard ₹500 / 2% paper account. */
function planForRow(row: ScanRow, capital: number, risk_pct: number) {
  const entry = row.price;
  const stop = round(Math.max(0.05, entry - 1.5 * row.atr));
  const target = round(entry + 3 * row.atr);
  const input: PlanInput = { symbol: row.symbol, entry, stop, target, capital, risk_pct };
  return computePlan(input);
}

/**
 * Confirms a candidate two ways: the EMA9/21 trend-following rule actually beat buy-and-hold on
 * this stock's own recent history (the same strategy `backtest` already grades), and the
 * random-walk forecast's 5-session median is still above today's close. A candidate that fails
 * either check is dropped rather than shown as a pick.
 */
async function confirm(row: ScanRow, db: D1Database) {
  const { candles } = await dailyHistory(db, row.symbol, 6);
  if (candles.length < 90) return null;
  const bt = backtest(candles);
  const fc = forecastPrice(candles, [FORECAST_HORIZON], 70);
  const band = fc.bands[0];
  const strategyEdge = bt.strategy_return_pct - bt.buy_hold_return_pct;
  const forecastBullish = band.median > fc.last_close;
  if (strategyEdge <= 0 || !forecastBullish) return null;
  return {
    strategy: "EMA 9/21 long-only crossover (6mo backtest)",
    strategy_return_pct: bt.strategy_return_pct,
    buy_hold_return_pct: bt.buy_hold_return_pct,
    strategy_edge_pct: round(strategyEdge),
    max_drawdown_pct: bt.max_drawdown_pct,
    forecast_horizon_sessions: FORECAST_HORIZON,
    forecast_median: band.median,
    forecast_low: band.low,
    forecast_high: band.high,
    forecast_implied_return_pct: round((band.median / fc.last_close - 1) * 100),
  };
}

/**
 * Picks the BUY-signal scanner rows whose trend-following strategy has actually beaten
 * buy-and-hold on their own history and whose price forecast still points up, sizes an
 * entry/stop/target plan for each, and marks any already-open paper trade with its live P&L.
 */
export async function buildPicks(
  scan: ScanLike,
  openTrades: OpenTradeLike[],
  db: D1Database,
  capital: number,
  risk_pct: number
) {
  const candidates = scan.results
    .filter((r) => r.signal === "BUY")
    .sort((a, b) => b.score - a.score || b.volume_ratio - a.volume_ratio)
    .slice(0, MAX_ENRICHED);

  const failures: { symbol: string; error: string }[] = [];
  const confirmed = await Promise.all(
    candidates.map(async (row) => {
      try {
        const confirmation = await confirm(row, db);
        return confirmation ? { row, confirmation } : null;
      } catch (e) {
        failures.push({ symbol: row.symbol, error: (e as Error).message.slice(0, 160) });
        return null;
      }
    })
  );

  const picks = confirmed
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .sort((a, b) => b.confirmation.forecast_implied_return_pct - a.confirmation.forecast_implied_return_pct)
    .map(({ row, confirmation }) => {
      const plan = planForRow(row, capital, risk_pct);
      const openTrade = openTrades.find((t) => t.status === "OPEN" && t.symbol === row.symbol);
      return {
        symbol: row.symbol,
        price: row.price,
        change_pct: row.change_pct,
        setup: row.setup,
        score: row.score,
        bullish_signal_count: row.bullish_signal_count,
        rsi: row.rsi,
        volume_ratio: row.volume_ratio,
        entry: plan.entry,
        stop: plan.stop,
        target: plan.target,
        reward_risk: plan.reward_risk,
        quantity: plan.quantity,
        position_value: plan.position_value,
        risk_at_stop: plan.risk_at_stop,
        gross_profit_at_target_inr: plan.gross_profit_at_target_inr,
        estimated_net_profit_at_target_inr: plan.estimated_net_profit_at_target_inr,
        feasible: plan.feasible,
        bar_time: row.bar_time,
        interval: row.interval,
        confirmation,
        open_paper_trade: openTrade
          ? {
              id: openTrade.id,
              quantity: openTrade.quantity,
              entry: openTrade.entry,
              unrealized_pnl: round((row.price - openTrade.entry) * openTrade.quantity),
            }
          : null,
      };
    });

  return {
    style: scan.style,
    scanned: scan.scanned,
    requested: scan.requested,
    next_offset: scan.next_offset,
    candidates_considered: candidates.length,
    returned: picks.length,
    picks,
    failures,
    source: scan.source,
    as_of: scan.as_of,
    universe: scan.universe,
    warnings: scan.warnings,
    caveat:
      "Each pick must clear two checks: its EMA9/21 trend strategy has beaten buy-and-hold on its own trailing 6-month history, and a random-walk forecast still projects a higher close 5 sessions out. Both read past behaviour only, exclude costs/slippage/events, and are not a guarantee. Entry is the last traded price; stop and target come from 1.5x/3x the 14-day ATR, sized for the standard ₹500/2% paper account. No broker order is placed.",
  };
}
