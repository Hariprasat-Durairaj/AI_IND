export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Series = (number | null)[];

/** pandas ewm(span, adjust=False).mean() */
export function ema(values: number[], span: number): number[] {
  const alpha = 2 / (span + 1);
  const out: number[] = [];
  values.forEach((v, i) => out.push(i === 0 ? v : alpha * v + (1 - alpha) * out[i - 1]));
  return out;
}

function rolling(values: Series, window: number, fn: (w: number[]) => number): Series {
  return values.map((_, i) => {
    if (i < window - 1) return null;
    const slice = values.slice(i - window + 1, i + 1);
    return slice.includes(null) ? null : fn(slice as number[]);
  });
}

const mean = (w: number[]) => w.reduce((a, b) => a + b, 0) / w.length;

export const rollingMean = (values: Series, window: number) => rolling(values, window, mean);

/** Sample standard deviation (ddof=1), the pandas default. */
export const rollingStd = (values: Series, window: number) =>
  rolling(values, window, (w) => {
    const m = mean(w);
    return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / (w.length - 1));
  });

/** Simple-average RSI. Null when undefined, including windows with no losses. */
export function rsi14(closes: number[]): Series {
  const delta: Series = closes.map((c, i) => (i === 0 ? null : c - closes[i - 1]));
  const gain = rollingMean(delta.map((d) => (d === null ? null : Math.max(d, 0))), 14);
  const loss = rollingMean(delta.map((d) => (d === null ? null : Math.max(-d, 0))), 14);
  return closes.map((_, i) => {
    const g = gain[i];
    const l = loss[i];
    return g === null || l === null || l === 0 ? null : 100 - 100 / (1 + g / l);
  });
}

export function atr14(candles: Candle[]): Series {
  const trueRange = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prev = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
  });
  return rollingMean(trueRange, 14);
}
