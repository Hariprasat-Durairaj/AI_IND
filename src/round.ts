/** Python-compatible round(): correct decimal rounding, exact ties to even. */
export function round(n: number, digits = 2): number {
  const scaled = n * 10 ** digits;
  const isExactTie = Math.abs(scaled % 1) === 0.5 && Number.isInteger(n * 2 ** (digits + 1));
  if (isExactTie) return (2 * Math.round(scaled / 2)) / 10 ** digits;
  return Number(n.toFixed(digits)) + 0;
}
