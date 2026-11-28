// Grid setup estimates, CEX-style: the user commits an investment (margin) at a leverage. Pure.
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
  /** Worst-case liquidation if price falls through every buy (long) / rises through every sell (short); null = none. */
  liqDown: number | null;
  liqUp: number | null;
  /** Either liquidation price falls inside the grid's range. */
  liqInsideRange: boolean;
}
export interface EstimateInput {
  lower: number;
  upper: number;
  levels: number;
  investment: number;
  leverage: number;
  mark: number;
  makerFee: number;
  baseLotsDecimals: number;
  maxLeverage: number;
  /** Maintenance margin as a fraction of notional. */
  maintenanceFraction: number;
}

const MAX_LEVELS = 60;

/** The bot's own checks (buildGrid), then the estimate. Levels and the empty level follow buildGrid exactly. */
export function estimate(i: EstimateInput): Estimate | { error: string } {
  const { lower: L, upper: U, levels: N, investment: C, leverage: lev, mark: P, makerFee: f, baseLotsDecimals: d, maxLeverage, maintenanceFraction: m } = i;
  if (!Number.isInteger(N) || N < 2 || N > MAX_LEVELS) return { error: `Number of grids must be a whole number from 2 to ${MAX_LEVELS}` };
  if (!(L > 0) || !(U > L)) return { error: "The lower price must be positive and below the upper price" };
  if (!(C > 0)) return { error: "Investment must be more than 0" };
  if (!(lev >= 1 && lev <= maxLeverage)) return { error: `Leverage must be from 1x to ${maxLeverage}x` };
  if (!(P >= L && P <= U)) return { error: `The price ${P} is outside the range ${L}–${U}` };
  const usdPerOrder = (C * lev) / N;
  const lots = Math.floor((usdPerOrder / P) * 10 ** d);
  if (lots < 1) return { error: "Each order would be below the smallest order size: raise the investment or leverage, or use fewer grids" };
  const q = lots / 10 ** d;
  const spacing = (U - L) / N;
  const levels = Array.from({ length: N + 1 }, (_, k) => L + k * spacing);
  let e0 = 0;
  for (let k = 1; k <= N; k++) if (Math.abs(levels[k]! - P) < Math.abs(levels[e0]! - P)) e0 = k;
  const buys = levels.slice(0, e0);
  const sells = levels.slice(e0 + 1);
  const trip = (p: number) => spacing * q - f * q * (2 * p + spacing);
  const pctAt = (p: number) => trip(p) / (q * p);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  // equity C + Q(x − E) = m·Q·x for the long; C + Q(E − x) = m·Q·x for the short
  const longQ = buys.length * q;
  const shortQ = sells.length * q;
  const down = longQ ? (longQ * mean(buys) - C) / (longQ * (1 - m)) : 0;
  const up = shortQ ? (C + shortQ * mean(sells)) / (shortQ * (1 + m)) : 0;
  const liqDown = down > 0 ? down : null;
  const liqUp = shortQ ? up : null;
  return {
    usdPerOrder,
    spacing,
    sizeBase: q,
    buyOrders: buys.length,
    sellOrders: sells.length,
    profitPerTrip: trip((L + U) / 2 - spacing / 2),
    pctPerTripMin: pctAt(U - spacing),
    pctPerTripMax: pctAt(L),
    liqDown,
    liqUp,
    liqInsideRange: (liqDown !== null && liqDown > L) || (liqUp !== null && liqUp < U),
  };
}
