// How a return and its volatility compound (docs/FORMULAS.md §5–§6), shared by the projection model
// (server/analytics/model.ts) and the planning engines (shared/planning-lab), so the two never disagree.

/**
 * Log-return parameters of a lognormal annual growth factor with arithmetic mean return μ and
 * standard deviation σ: s² = ln(1 + σ²/(1+μ)²), m = ln(1+μ) − s²/2.
 */
export function logParams(mu: number, sigma: number): { m: number; s2: number } {
  const s2 = Math.log(1 + (sigma * sigma) / ((1 + mu) * (1 + mu)));
  return { m: Math.log(1 + mu) - s2 / 2, s2 };
}

/** Median annual growth, e^m − 1: what a typical year compounds at (below the mean μ). */
export function medianGrowth(mu: number, sigma: number): number {
  return Math.exp(logParams(mu, sigma).m) - 1;
}

/** Monthly factor for an annual rate: (1+r)^(1/12). */
export const monthly = (annual: number) => Math.pow(1 + annual, 1 / 12);
