import type { Candle } from "./indicators.ts";
import { round } from "./round.ts";

/** One-sided z-score for a two-sided confidence interval, e.g. 80% -> 1.2816. */
function zFor(confidencePct: number): number {
  const p = 0.5 + confidencePct / 200;
  // Acklam's rational approximation of the inverse normal CDF, accurate to ~1e-9 over (0,1).
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  const tail = (q: number) =>
    -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  if (p < plow) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - plow) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

const LOOKBACK = 60; // trading days used to estimate daily drift/volatility

function logReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) out.push(Math.log(closes[i] / closes[i - 1]));
  return out;
}

function driftAndVol(returns: number[]): { drift: number; vol: number } {
  const n = returns.length;
  const mean = returns.reduce((a, b) => a + b, 0) / n;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  return { drift: mean, vol: Math.sqrt(variance) };
}

export interface ForecastBand {
  horizon_sessions: number;
  median: number;
  low: number;
  high: number;
}

export interface Scenario {
  label: "Bullish" | "Bearish" | "Sideways";
  probability_pct: number;
  horizon_sessions: number;
  target: number | null;
  invalidation: number | null;
}

export interface Forecast {
  last_close: number;
  last_date: string;
  drift_pct_per_session: number;
  volatility_pct_per_session: number;
  lookback_sessions: number;
  confidence_pct: number;
  bands: ForecastBand[];
  scenarios: Scenario[];
}

/** Standard normal CDF via the Abramowitz & Stegun erf approximation (max error ~1.5e-7). */
function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

/**
 * Splits the longest horizon's projected return into bullish, bearish and sideways
 * probability mass (sideways = within half a volatility band of flat), carrying that
 * band's edges as rough targets and the nearest horizon's edges as invalidation levels.
 * Same random-walk assumption as the bands above: a read on past drift/volatility, not a
 * prediction of news or events.
 */
function buildScenarios(drift: number, vol: number, bands: ForecastBand[]): Scenario[] {
  if (!bands.length || vol <= 0) return [];
  const near = bands[0];
  const far = bands.at(-1)!;
  const spread = (drift * far.horizon_sessions) / (vol * Math.sqrt(far.horizon_sessions));
  const half = 0.5;
  const pBull = 1 - normalCdf(half - spread);
  const pBear = normalCdf(-half - spread);
  const pSide = Math.max(0, 1 - pBull - pBear);
  return [
    { label: "Bullish", probability_pct: round(100 * pBull, 1), horizon_sessions: far.horizon_sessions, target: far.high, invalidation: near.low },
    { label: "Bearish", probability_pct: round(100 * pBear, 1), horizon_sessions: far.horizon_sessions, target: far.low, invalidation: near.high },
    { label: "Sideways", probability_pct: round(100 * pSide, 1), horizon_sessions: near.horizon_sessions, target: null, invalidation: null },
  ];
}

/**
 * Projects the closing price forward as a random walk with drift: median follows the trailing
 * mean daily log return, and the interval widens with the square root of time using the trailing
 * daily volatility. This is a statistical extrapolation of past behaviour, not a prediction of
 * news, earnings or other events, and it gets less reliable the further out it looks.
 */
export function forecastPrice(candles: Candle[], horizons: number[], confidencePct = 80): Forecast {
  const closes = candles.map((c) => c.close);
  const tail = closes.slice(-(LOOKBACK + 1));
  const returns = logReturns(tail);
  const { drift, vol } = driftAndVol(returns);
  const z = zFor(confidencePct);
  const lastClose = closes.at(-1)!;
  const bands = horizons.map((h) => {
    const medianLog = drift * h;
    const spread = z * vol * Math.sqrt(h);
    return {
      horizon_sessions: h,
      median: round(lastClose * Math.exp(medianLog)),
      low: round(lastClose * Math.exp(medianLog - spread)),
      high: round(lastClose * Math.exp(medianLog + spread)),
    };
  });
  return {
    last_close: round(lastClose),
    last_date: "",
    drift_pct_per_session: round(drift * 100, 3),
    volatility_pct_per_session: round(vol * 100, 3),
    lookback_sessions: returns.length,
    confidence_pct: confidencePct,
    bands,
    scenarios: buildScenarios(drift, vol, bands),
  };
}

export interface BacktestAccuracy {
  horizon_sessions: number;
  trials: number;
  hit_rate_pct: number;
  mape_pct: number;
  directional_accuracy_pct: number;
}

/**
 * Walks forward through history: at each past session with enough trailing data, forecasts
 * `horizon` sessions ahead using only data available up to that point, then compares the
 * forecast to what the close actually did. This is the only way to know how trustworthy this
 * method has been for a given stock, since checking a forecast against the data used to build it
 * would be meaningless.
 */
export function backtestForecast(candles: Candle[], horizon: number, confidencePct = 80): BacktestAccuracy | null {
  const closes = candles.map((c) => c.close);
  const z = zFor(confidencePct);
  let trials = 0;
  let hits = 0;
  let apeSum = 0;
  let directionHits = 0;
  for (let i = LOOKBACK + 1; i + horizon < closes.length; i++) {
    const trailing = closes.slice(i - LOOKBACK, i + 1);
    const returns = logReturns(trailing);
    const { drift, vol } = driftAndVol(returns);
    const base = closes[i];
    const medianLog = drift * horizon;
    const spread = z * vol * Math.sqrt(horizon);
    const predicted = base * Math.exp(medianLog);
    const low = base * Math.exp(medianLog - spread);
    const high = base * Math.exp(medianLog + spread);
    const actual = closes[i + horizon];
    trials++;
    if (actual >= low && actual <= high) hits++;
    apeSum += Math.abs(actual - predicted) / actual;
    const predictedUp = medianLog > 0;
    const actualUp = actual > base;
    if (predictedUp === actualUp) directionHits++;
  }
  if (!trials) return null;
  return {
    horizon_sessions: horizon,
    trials,
    hit_rate_pct: round((100 * hits) / trials, 1),
    mape_pct: round((100 * apeSum) / trials, 2),
    directional_accuracy_pct: round((100 * directionHits) / trials, 1),
  };
}
