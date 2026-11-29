// Grid setup estimates, CEX-style: the user commits an investment (margin) at a leverage. Pure.
// The grid, its order size and every margin and liquidation figure come from the bot's own buildGrid and
// gridMargin (the numbers Start enforces); only the fee-per-trip figures are worked out here.
import { buildGrid, usdPerTick } from "../../../src/grid.js";
import { gridMargin } from "../../../src/margin.js";

export interface Estimate {
  /** Investment × leverage ÷ grids: the notional of each order. */
  usdPerOrder: number;
  spacing: number;
  /** Base units per order (rounded down to the market's lot). */
  sizeBase: number;
  buyOrders: number;
  sellOrders: number;
  /** Round-trip profit at mid-range, fees deducted. */
  profitPerTrip: number;
  /** Round-trip return range, fees deducted: smallest at the top of the range, largest at the bottom. */
  pctPerTripMin: number;
  pctPerTripMax: number;
  /** The grid's budget liquidation price if price falls through every buy (long) / rises through every sell (short); null = none. */
  liqDown: number | null;
  liqUp: number | null;
  /** Either liquidation price falls inside the grid's range. */
  liqInsideRange: boolean;
  /** What Phoenix would reserve for the grid at the price: worst side × price ÷ max leverage. */
  initialMarginUsd: number;
  /** The margin the grid must be able to post (the bot's Start check): worst side at the higher of the price and its average order price ÷ max leverage. */
  requiredMarginUsd: number;
  /** Worst case each side, in base units: every buy filled (long), every sell filled (short). */
  maxLongBase: number;
  maxShortBase: number;
  /** Largest one-side notional ÷ investment. */
  leverageUsed: number;
}
export interface EstimateInput {
  lower: number;
  upper: number;
  levels: number;
  investment: number;
  leverage: number;
  mark: number;
  makerFee: number;
  tickSize: number;
  baseLotsDecimals: number;
  maxLeverage: number;
  /** Maintenance margin as a fraction of notional. */
  maintenanceFraction: number;
}

const MAX_LEVELS = 60;

/** The form's own checks, then the bot's buildGrid and gridMargin for the same grid, with budget = investment. */
export function estimate(i: EstimateInput): Estimate | { error: string } {
  const { lower: L, upper: U, levels: N, investment: C, leverage: lev, mark: P, makerFee: f, tickSize, baseLotsDecimals: d, maxLeverage, maintenanceFraction } = i;
  if (!Number.isInteger(N) || N < 2 || N > MAX_LEVELS) return { error: `Number of grids must be a whole number from 2 to ${MAX_LEVELS}` };
  if (!(L > 0) || !(U > L)) return { error: "The lower price must be positive and below the upper price" };
  if (!(C > 0)) return { error: "Investment must be more than 0" };
  if (!(lev >= 1 && lev <= maxLeverage)) return { error: `Leverage must be from 1x to ${maxLeverage}x` };
  if (!(P >= L && P <= U)) return { error: `The price ${P} is outside the range ${L}–${U}` };
  const usdPerOrder = (C * lev) / N;
  const market = { tickSize, baseLotsDecimals: d, makerFee: f, maxLeverage, maintenanceFraction };
  const g = buildGrid({ symbol: "", lower: L, upper: U, levels: N, usdPerOrder, marginBudgetUsd: C }, market, P, 0);
  if ("error" in g) return { error: /below one base lot/.test(g.error) ? "Each order would be below the smallest order size: raise the investment or leverage, or use fewer grids" : g.error };
  const m = gridMargin(g, Math.round(P / usdPerTick(market)), C);
  // the bot refuses these at Start (its budget check): refuse them here too, with the same number
  if (C < m.requiredMarginUsd) return { error: `Investment is below the margin this grid needs: $${m.requiredMarginUsd.toFixed(2)} at ${maxLeverage}x. Raise the investment, or lower the leverage or the number of grids.` };
  const base = (lots: number) => lots / 10 ** d;
  const q = base(g.sizeLots);
  const spacing = (U - L) / N;
  const resting = Object.values(g.resting);
  const trip = (p: number) => spacing * q - f * q * (2 * p + spacing);
  const pctAt = (p: number) => trip(p) / (q * p);
  return {
    usdPerOrder,
    spacing,
    sizeBase: q,
    buyOrders: resting.filter((r) => r.side === "buy").length,
    sellOrders: resting.filter((r) => r.side === "sell").length,
    profitPerTrip: trip((L + U) / 2 - spacing / 2),
    pctPerTripMin: pctAt(U - spacing),
    pctPerTripMax: pctAt(L),
    liqDown: m.liqDown,
    liqUp: m.liqUp,
    liqInsideRange: (m.liqDown !== null && m.liqDown > L) || (m.liqUp !== null && m.liqUp < U),
    initialMarginUsd: m.initialMarginUsd,
    requiredMarginUsd: m.requiredMarginUsd,
    maxLongBase: base(m.longLots),
    maxShortBase: base(m.shortLots),
    leverageUsed: m.leverage,
  };
}
