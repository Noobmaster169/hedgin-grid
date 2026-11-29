import { type GridState, notionalUsd } from "./grid.js";

/**
 * Whether the vault's collateral can carry this grid, checked before any order is placed. Pure.
 *
 * Worst case, the price runs straight through one side: every buy fills (long) or every sell fills
 * (short). The grid is refused when the collateral can't open that side at the market's maximum
 * leverage, when that side would be liquidated inside the grid's own range, or when a stop price sits
 * beyond the liquidation price it is meant to prevent. Collateral is the whole cross-margin account:
 * other positions are ignored, so this is the most the grid could have, never less.
 */
export function startRisk(g: GridState, collateralUsd: number): { ok: true; liqDown: number | null; liqUp: number | null } | { error: string } {
  const { maxLeverage, maintenanceFraction: m } = g.market;
  if (!maxLeverage || m === undefined) return { ok: true, liqDown: null, liqUp: null };
  const usd = (priceTicks: number) => notionalUsd(g.market, priceTicks, 10 ** g.market.baseLotsDecimals);
  const q = g.sizeLots / 10 ** g.market.baseLotsDecimals;
  const sides = { buy: [] as number[], sell: [] as number[] };
  for (const r of Object.values(g.resting)) sides[r.side].push(usd(r.priceTicks));
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const longNotional = sum(sides.buy) * q;
  const shortNotional = sum(sides.sell) * q;
  const needed = Math.max(longNotional, shortNotional) / maxLeverage;
  const money = (n: number) => `$${n.toFixed(2)}`;
  if (collateralUsd < needed) {
    return { error: `not enough collateral: this grid can hold up to ${money(Math.max(longNotional, shortNotional))} on one side, which needs ${money(needed)} of margin at ${maxLeverage}x, and the vault has ${money(collateralUsd)} on Phoenix. Lower the size or add margin.` };
  }
  // long: C + Q(x − E) = m·Q·x; short: C + Q(E − x) = m·Q·x, with E the average entry of that side
  const longQ = sides.buy.length * q;
  const shortQ = sides.sell.length * q;
  const down = longQ ? (longNotional - collateralUsd) / (longQ * (1 - m)) : 0;
  const liqDown = down > 0 ? down : null;
  const liqUp = shortQ ? (collateralUsd + shortNotional) / (shortQ * (1 + m)) : null;
  const { lower, upper, stopBelow, stopAbove } = g.config;
  const fix = "Lower the size, add margin or narrow the range.";
  if (liqDown !== null && liqDown > lower) return { error: `this grid could be liquidated near ${money(liqDown)}, inside its own range (${lower}–${upper}), if the price falls through every buy. ${fix}` };
  if (liqUp !== null && liqUp < upper) return { error: `this grid could be liquidated near ${money(liqUp)}, inside its own range (${lower}–${upper}), if the price rises through every sell. ${fix}` };
  // a stop price only protects if the price reaches it before the liquidation price
  if (stopBelow !== undefined && liqDown !== null && stopBelow <= liqDown) return { error: `the lower stop price ${stopBelow} is beyond the estimated liquidation price ${money(liqDown)}: the position would be liquidated first. Raise the stop or add margin.` };
  if (stopAbove !== undefined && liqUp !== null && stopAbove >= liqUp) return { error: `the upper stop price ${stopAbove} is beyond the estimated liquidation price ${money(liqUp)}: the position would be liquidated first. Lower the stop or add margin.` };
  return { ok: true, liqDown, liqUp };
}
