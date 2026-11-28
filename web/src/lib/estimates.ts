// Grid estimates shown before Start (spec "Estimates"). Pure.
export interface Estimate { spacing: number; sizeBase: number; profitPerTrip: number; pctPerTrip: number; marginNeeded: number }
export interface EstimateInput { lower: number; upper: number; levels: number; usdPerOrder: number; mark: number; makerFee: number; baseLotsDecimals: number; maxLeverage: number }

const MAX_LEVELS = 60;

/** The same checks and messages as the bot's buildGrid, then the estimate formulas. */
export function estimate(i: EstimateInput): Estimate | { error: string } {
  const { lower: L, upper: U, levels: N, usdPerOrder: A, mark: P, makerFee: f, baseLotsDecimals: d, maxLeverage } = i;
  if (!Number.isInteger(N) || N < 2 || N > MAX_LEVELS) return { error: `levels must be a whole number from 2 to ${MAX_LEVELS}` };
  if (!(L > 0) || !(U > L)) return { error: "lower must be positive and below upper" };
  if (!(A > 0)) return { error: "usdPerOrder must be positive" };
  if (!(P >= L && P <= U)) return { error: `mark ${P} is outside the range ${L}–${U}` };
  const lots = Math.floor((A / P) * 10 ** d);
  if (lots < 1) return { error: "usdPerOrder is below one base lot" };
  const sizeBase = lots / 10 ** d;
  const spacing = (U - L) / N;
  const level = (L + U) / 2 - spacing / 2;
  const profitPerTrip = spacing * sizeBase - f * sizeBase * (2 * level + spacing);
  return { spacing, sizeBase, profitPerTrip, pctPerTrip: profitPerTrip / (sizeBase * level), marginNeeded: (N * A) / Math.max(1, maxLeverage) };
}
