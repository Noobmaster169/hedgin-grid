// Grid setup estimates, CEX-style: the user commits an investment (margin) at a leverage. Pure.
// The grid, its order size and every margin and liquidation figure come from the bot's own buildGrid and
// gridMargin (the numbers Start enforces); only the fee-per-trip figures are worked out here.
import { type GridMode, buildGrid, notionalUsd, openingOrder, usdPerTick, withOpening } from "../../../src/grid.js";
import { fitsFree, gridMargin, liqInsideRange } from "../../../src/margin.js";
import { usd } from "./format.js";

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
  /** Their value at the price (USD). */
  maxLongUsd: number;
  maxShortUsd: number;
  /** Largest one-side notional ÷ investment. */
  leverageUsed: number;
  /** A long or short grid's opening order at Start (its size in base units, its value at the mark); null for neutral. */
  opening: { side: "buy" | "sell"; base: number; usd: number } | null;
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
  /** Absent = neutral. */
  mode?: GridMode;
  /** The opening order's fee rate (taker); absent = 0. */
  takerFee?: number;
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
  const market = { tickSize, baseLotsDecimals: d, makerFee: f, takerFee: i.takerFee, maxLeverage, maintenanceFraction };
  const built = buildGrid({ symbol: "", ...(i.mode ? { mode: i.mode } : {}), lower: L, upper: U, levels: N, usdPerOrder, marginBudgetUsd: C }, market, P, 0);
  if ("error" in built) return { error: /below one base lot/.test(built.error) ? "Each order would be below the smallest order size: raise the investment or leverage, or use fewer grids" : built.error };
  const markTicks = Math.round(P / usdPerTick(market));
  // as Start checks it: a long or short grid with its opening booked at the mark
  const g = withOpening(built, markTicks, i.takerFee);
  const open = openingOrder(g);
  const m = gridMargin(g, markTicks, C);
  // the bot refuses these at Start (its budget check): refuse them here too, with the same number
  if (C < m.requiredMarginUsd) return { error: `Investment is below the margin this grid needs: $${m.requiredMarginUsd.toFixed(2)} at ${lev}x leverage on a ${maxLeverage}x market. Lower the leverage.` };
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
    liqInsideRange: liqInsideRange(m, { lower: L, upper: U }) !== null,
    initialMarginUsd: m.initialMarginUsd,
    requiredMarginUsd: m.requiredMarginUsd,
    maxLongBase: base(m.longLots),
    maxShortBase: base(m.shortLots),
    maxLongUsd: notionalUsd(market, markTicks, m.longLots),
    maxShortUsd: notionalUsd(market, markTicks, m.shortLots),
    leverageUsed: m.leverage,
    opening: open ? { side: open.side, base: base(open.lots), usd: notionalUsd(market, markTicks, open.lots) } : null,
  };
}

/**
 * Whether the vault has the investment free: Available is the account's equity that no grid's budget holds, a
 * halted grid's included (the bot's `account.freeUsd`); a budget fits it to the cent (`fitsFree`, as Start checks). Null = fine, no investment typed yet, or the vault not read yet (Start checks it then).
 */
export function fundsProblem(investment: number, account: { equityUsd: number | null; allocatedUsd: number; freeUsd: number | null; outsideMarginUsd?: number }): string | null {
  if (!Number.isFinite(investment)) return null;
  // before the bot has read the vault, Start reads it and checks the budget itself
  if (account.freeUsd === null || account.equityUsd === null) return null;
  // the bot's own test, to the cent: a budget typed as the free amount shown fits
  if (fitsFree(investment, account.freeUsd)) return null;
  const held = `${usd(account.allocatedUsd)} of the account's ${usd(account.equityUsd)} equity is set aside for your grids${(account.outsideMarginUsd ?? 0) > 0 ? " and for the margin of your other open positions" : ""}.`;
  if (account.freeUsd <= 0) return `Nothing is free: ${held}`;
  return `Investment is more than the ${usd(account.freeUsd)} that is free. ${held}`;
}
