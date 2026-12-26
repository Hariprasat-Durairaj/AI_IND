import { round } from "./round.ts";

/** Illustrative broker cost model. Update rates to match the selected broker and current regulations. */
export const COSTS = {
  brokerage_per_order: 20.0,
  stt_sell_intraday: 0.00025,
  exchange_txn: 0.0000297,
  sebi_turnover: 0.000001,
  gst: 0.18,
  stamp_buy: 0.00003,
};

export class InputError extends Error {}

export interface PlanInput {
  symbol: string;
  entry: number;
  stop: number;
  target: number | null;
  capital: number;
  risk_pct: number;
}

export function positive(body: any, field: string, fallback?: number): number {
  const value = body?.[field] === undefined && fallback !== undefined ? fallback : body?.[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new InputError(`${field} must be a number greater than 0`);
  }
  return value;
}

export function parsePlan(body: any): PlanInput {
  if (typeof body?.symbol !== "string") throw new InputError("symbol is required");
  const risk_pct = positive(body, "risk_pct", 2);
  if (risk_pct > 2) throw new InputError("risk_pct must be 2 or less");
  return {
    symbol: body.symbol,
    entry: positive(body, "entry"),
    stop: positive(body, "stop"),
    target: body.target == null ? null : positive(body, "target"),
    capital: positive(body, "capital", 500),
    risk_pct,
  };
}

/** Estimated round-trip brokerage/STT/exchange/SEBI/GST/stamp charges for a buy at `entryValue` and sell at `exitValue`. */
function estimateCharges(entryValue: number, exitValue: number): number {
  const turnover = entryValue + exitValue;
  const brokerage = Math.min(COSTS.brokerage_per_order * 2, turnover * 0.0003);
  const exchange = turnover * COSTS.exchange_txn;
  return (
    brokerage +
    exchange +
    turnover * COSTS.sebi_turnover +
    exitValue * COSTS.stt_sell_intraday +
    entryValue * COSTS.stamp_buy +
    (brokerage + exchange) * COSTS.gst
  );
}

export function computePlan(req: PlanInput) {
  const riskCash = (req.capital * req.risk_pct) / 100;
  const perShare = req.entry - req.stop;
  const quantity = Math.max(0, Math.min(Math.floor(riskCash / perShare), Math.floor(req.capital / req.entry)));
  const gross = quantity * req.entry;
  const risk = quantity * perShare;
  const target = req.target ?? req.entry + perShare * 2;

  const charges = estimateCharges(gross, gross);
  const grossProfitAtTarget = quantity * (target - req.entry);
  const chargesAtTarget = estimateCharges(gross, quantity * target);

  return {
    symbol: req.symbol.toUpperCase(),
    capital: req.capital,
    risk_pct: req.risk_pct,
    max_risk_inr: round(riskCash),
    quantity,
    position_value: round(gross),
    risk_at_stop: round(risk),
    unused_cash: round(req.capital - gross),
    entry: req.entry,
    stop: req.stop,
    target: round(target),
    reward_risk: round((target - req.entry) / perShare),
    estimated_round_trip_costs_inr: round(charges),
    estimated_net_risk_inr: round(risk + charges),
    gross_profit_at_target_inr: round(grossProfitAtTarget),
    estimated_costs_at_target_inr: round(chargesAtTarget),
    estimated_net_profit_at_target_inr: round(grossProfitAtTarget - chargesAtTarget),
    feasible: quantity > 0 && risk + charges <= riskCash,
    cost_model: "Illustrative estimate; broker and current statutory rates vary",
  };
}
