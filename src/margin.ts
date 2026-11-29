import { type GridState, gridPnl, notionalUsd } from "./grid.js";

/**
 * One margin model for the bot and the page, on Phoenix's own rules. Pure.
 *
 * The account is cross margin: one collateral balance backs every grid. Phoenix reserves, per market,
 * initial margin = worst-side base quantity × price ÷ max leverage, where resting orders count (worst side
 * = the larger of position + resting buys and −position + resting sells, each floored at 0). Maintenance is
 * half of that, and below three quarters of it Phoenix cancels the account's orders.
 *
 * Each grid has a margin budget. Its budget left is what it would be worth if its budget were its own
 * account; its budget liquidation price on a side is where, with every resting order of that side filled,
 * budget left equals that position's maintenance margin. While every grid's price stays inside its own
 * budget liquidation prices and the budgets fit the collateral, the account is above maintenance, so the
 * real liquidation is at or beyond these prices.
 */

/**
 * Phoenix: maintenance is half of initial margin, orders are cancelled at three quarters. For a grid's
 * liquidation price the market's own `maintenanceFraction` (of notional) is authoritative; these are for the account's margins.
 */
export const MAINTENANCE_OF_INITIAL = 0.5;
export const CANCEL_OF_INITIAL = 0.75;

export interface GridMargin {
  /**
   * Worst case each side, in lots: inventory plus every resting order of that side, floored at 0. A stopped or
   * halted grid's orders were cancelled: its sides are its inventory alone (0 once it was closed).
   */
  longLots: number;
  shortLots: number;
  /** What Phoenix reserves for this grid now: max(longLots, shortLots) in base × price ÷ max leverage. NaN when the market's max leverage is unknown. */
  initialMarginUsd: number;
  /**
   * The initial margin of the grid's inventory alone, its resting orders left out: |inventory| in base × price ÷
   * max leverage (0 with no inventory). NaN when the market's max leverage is unknown.
   */
  positionMarginUsd: number;
  /**
   * The margin the grid must be able to post: each side's worst-case lots at the higher of the price and that
   * side's average order price (initial margin grows as the price runs through the side), over max leverage;
   * the larger side. What Start's budget check compares with the budget. NaN when max leverage is unknown.
   */
  requiredMarginUsd: number;
  /** The side `requiredMarginUsd` comes from, and the price (USD) its lots were valued at. */
  requiredSide: "long" | "short";
  requiredPriceUsd: number;
  /** budget − fees + funding + cash + inventory × price: the grid as if its budget were its own account. */
  budgetLeftUsd: number;
  /** Price at which, with every buy (sell) filled, budget left equals that position's maintenance margin. Null = none (or the market's maintenance is unknown). */
  liqDown: number | null;
  liqUp: number | null;
  /** Largest one-side notional (worst-side lots at the price) ÷ budget. */
  leverage: number;
}

/** The resting orders of each side: total lots and Σ priceTicks × lots (integers). None once stopped or halted: those were cancelled. */
function sides(g: GridState) {
  const s = { buy: { lots: 0, tickLots: 0 }, sell: { lots: 0, tickLots: 0 } };
  if (g.status === "stopped" || g.status === "halted") return s;
  for (const r of Object.values(g.resting)) {
    s[r.side].lots += r.remainingLots;
    s[r.side].tickLots += r.priceTicks * r.remainingLots;
  }
  return s;
}

export function gridMargin(g: GridState, priceTicks: number, budgetUsd: number): GridMargin {
  const mk = g.market;
  const { maxLeverage, maintenanceFraction: m } = mk;
  const p = gridPnl(g, null).positionLots;
  const s = sides(g);
  const longLots = Math.max(0, p + s.buy.lots);
  const shortLots = Math.max(0, -p + s.sell.lots);
  const worstLots = Math.max(longLots, shortLots);
  // what the grid has, the fills' quote included: its budget as if it were its own account, before its inventory
  const R = budgetUsd - (g.feesUsd ?? 0) + (g.fundingUsd ?? 0) + (g.cashUsd ?? 0);
  // Σ notional of a side's resting orders at their own prices: Σ ticks × lots in integers, converted once
  const buysUsd = notionalUsd(mk, 1, s.buy.tickLots);
  const sellsUsd = notionalUsd(mk, 1, s.sell.tickLots);
  const base = (lots: number) => lots / 10 ** mk.baseLotsDecimals;
  let liqDown: number | null = null;
  let liqUp: number | null = null;
  if (m !== undefined) {
    // long: R − buys + Q·x = m·Q·x;  short: R + sells − Q·x = m·Q·x
    if (longLots > 0) {
      const x = (buysUsd - R) / (base(longLots) * (1 - m));
      liqDown = x > 0 ? x : null;
    }
    if (shortLots > 0) {
      const x = (R + sellsUsd) / (base(shortLots) * (1 + m));
      liqUp = x > 0 ? x : null;
    }
  }
  const worstUsd = notionalUsd(mk, priceTicks, worstLots);
  // a side's lots at the higher of the price and its average order price (Σ ticks × lots ÷ Σ lots)
  const atTicks = (side: { lots: number; tickLots: number }) => (side.lots > 0 ? Math.max(priceTicks, side.tickLots / side.lots) : priceTicks);
  const long = { side: "long" as const, ticks: atTicks(s.buy), usd: notionalUsd(mk, atTicks(s.buy), longLots) };
  const short = { side: "short" as const, ticks: atTicks(s.sell), usd: notionalUsd(mk, atTicks(s.sell), shortLots) };
  const req = short.usd > long.usd ? short : long;
  return {
    longLots,
    shortLots,
    initialMarginUsd: maxLeverage ? worstUsd / maxLeverage : Number.NaN,
    positionMarginUsd: p === 0 ? 0 : maxLeverage ? notionalUsd(mk, priceTicks, Math.abs(p)) / maxLeverage : Number.NaN,
    requiredMarginUsd: maxLeverage ? req.usd / maxLeverage : Number.NaN,
    requiredSide: req.side,
    requiredPriceUsd: notionalUsd(mk, req.ticks, 10 ** mk.baseLotsDecimals),
    budgetLeftUsd: R + notionalUsd(mk, priceTicks, p),
    liqDown,
    liqUp,
    leverage: budgetUsd > 0 ? worstUsd / budgetUsd : Number.POSITIVE_INFINITY,
  };
}

const money = (n: number) => `$${n.toFixed(2)}`;

/**
 * Whether the grid may start with its budget, checked before anything on the market is cancelled or
 * placed. `priceTicks` is the start mark; `collateralUsd` the vault's settled collateral on Phoenix;
 * `allocatedUsd` what the running grids already claim of it.
 */
export function startCheck(g: GridState, priceTicks: number, a: { collateralUsd: number; allocatedUsd: number }): { ok: true; margin: GridMargin } | { error: string } {
  const budget = g.config.marginBudgetUsd;
  if (budget === undefined || !(budget > 0) || !Number.isFinite(budget)) return { error: "this grid has no margin budget: set how much of the vault's collateral it may use" };
  const { maxLeverage, maintenanceFraction, tierMaxLots, baseLotsDecimals } = g.market;
  if (!maxLeverage || maintenanceFraction === undefined) return { error: `${g.config.symbol}: margin rules unknown (no max leverage or maintenance margin for this market), so the grid's margin and liquidation price can't be checked` };
  const margin = gridMargin(g, priceTicks, budget);
  const base = (lots: number) => lots / 10 ** baseLotsDecimals;
  const sym = g.config.symbol;
  const fix = "Lower the size, raise the budget or narrow the range.";
  // (2) the top leverage applies up to the first tier's size only
  const worstLots = Math.max(margin.longLots, margin.shortLots);
  if (tierMaxLots !== undefined && worstLots > tierMaxLots) {
    return { error: `this grid can hold ${base(worstLots)} ${sym} on one side, more than the ${base(tierMaxLots)} ${sym} Phoenix allows at its top leverage of ${maxLeverage}x. Lower the size or use fewer levels.` };
  }
  // (3) the budget must fit what the running grids have not already claimed
  const free = a.collateralUsd - a.allocatedUsd;
  if (budget > free) {
    return { error: `the budget ${money(budget)} is more than the vault has free: the vault has ${money(a.collateralUsd)} on Phoenix, ${money(a.allocatedUsd)} is set aside for the running grids, ${money(free)} is free. Lower the budget or add margin.` };
  }
  // (4) Phoenix's initial margin for the worst side, at the higher of the mark and that side's average order price
  if (margin.requiredMarginUsd > budget) {
    const long = margin.requiredSide === "long";
    const lots = long ? margin.longLots : margin.shortLots;
    return { error: `this grid needs ${money(margin.requiredMarginUsd)} of initial margin at ${maxLeverage}x, more than its budget of ${money(budget)}: its ${margin.requiredSide} side, ${base(lots)} ${sym} with every ${long ? "buy" : "sell"} filled, valued at ${money(margin.requiredPriceUsd)} (the higher of the mark and that side's average order price). Lower the size or raise the budget.` };
  }
  // (5) the budget must carry each side to the end of the range
  const { lower, upper, stopBelow, stopAbove } = g.config;
  const { liqDown, liqUp } = margin;
  if (liqDown !== null && liqDown > lower) return { error: `with its budget of ${money(budget)}, this grid could be liquidated near ${money(liqDown)}, inside its own range (${lower}–${upper}), if the price falls through every buy. ${fix}` };
  if (liqUp !== null && liqUp < upper) return { error: `with its budget of ${money(budget)}, this grid could be liquidated near ${money(liqUp)}, inside its own range (${lower}–${upper}), if the price rises through every sell. ${fix}` };
  // (6) a stop price only protects if the price reaches it before the liquidation price
  if (stopBelow !== undefined && liqDown !== null && stopBelow <= liqDown) return { error: `the lower stop price ${stopBelow} is at or beyond this grid's budget liquidation price ${money(liqDown)}: the position would be liquidated first. Raise the stop or the budget.` };
  if (stopAbove !== undefined && liqUp !== null && stopAbove >= liqUp) return { error: `the upper stop price ${stopAbove} is at or beyond this grid's budget liquidation price ${money(liqUp)}: the position would be liquidated first. Lower the stop or raise the budget.` };
  return { ok: true, margin };
}

/** A live grid's claim on the collateral: budget + matched − fees + funding (its floating P&L is not collateral yet). */
export function allocatedUsd(g: GridState): number {
  return (g.config.marginBudgetUsd ?? 0) + g.spreadUsd - (g.feesUsd ?? 0) + (g.fundingUsd ?? 0);
}

/** A grid as the account's totals and the guard see it: its state and its price (null before the first trade or book check). */
export interface PricedGrid { g: GridState; priceTicks: number | null }

/**
 * The account's totals over its grids. `allocatedUsd`: the starting and running grids' claims (`allocatedUsd`);
 * `freeUsd` what is left of the collateral. `equityUsd`: the collateral plus the floating P&L of the starting,
 * running and halted grids that have a price; `initialMarginUsd` what Phoenix reserves for those same grids (one
 * whose market's margin rules are unknown adds 0), its cancel and maintenance margins Phoenix's fractions of it.
 * A grid with no price adds nothing to either, so both are then estimates.
 */
export interface AccountMargin { collateralUsd: number; allocatedUsd: number; freeUsd: number; equityUsd: number; initialMarginUsd: number; cancelMarginUsd: number; maintenanceMarginUsd: number }

const LIVE: readonly GridState["status"][] = ["starting", "running"];
const HOLDING: readonly GridState["status"][] = ["starting", "running", "halted"];

export function accountMargin(grids: PricedGrid[], collateralUsd: number): AccountMargin {
  let allocated = 0;
  let floating = 0;
  let initial = 0;
  for (const { g, priceTicks } of grids) {
    if (LIVE.includes(g.status)) allocated += allocatedUsd(g);
    if (!HOLDING.includes(g.status) || priceTicks === null) continue;
    floating += gridPnl(g, priceTicks).floatingUsd;
    const im = gridMargin(g, priceTicks, g.config.marginBudgetUsd ?? 0).initialMarginUsd;
    if (Number.isFinite(im)) initial += im;
  }
  return {
    collateralUsd,
    allocatedUsd: allocated,
    freeUsd: collateralUsd - allocated,
    equityUsd: collateralUsd + floating,
    initialMarginUsd: initial,
    cancelMarginUsd: CANCEL_OF_INITIAL * initial,
    maintenanceMarginUsd: MAINTENANCE_OF_INITIAL * initial,
  };
}

/** `margin-low` when the account's equity is below this many times its cancel margin. */
export const MARGIN_LOW_FACTOR = 1.25;

/** What the account guard finds; `gridIndex` is the grid's place in the list given to `guard`. */
export type GuardFinding = { kind: "over-allocated"; shortUsd: number } | { kind: "margin-low"; equityUsd: number; cancelMarginUsd: number } | { kind: "grid-over-budget"; gridIndex: number; budgetLeftUsd: number; maintenanceUsd: number };

/**
 * The account guard, on the totals `a` of `grids`. Pure; it stops nothing. `over-allocated`: the budgets no longer
 * fit the collateral. `margin-low`: equity within a quarter of the cancel margin (below it Phoenix cancels every
 * order of the account). `grid-over-budget`: a starting, running or halted grid with a price and an inventory
 * whose budget left is below its inventory's maintenance margin (`MAINTENANCE_OF_INITIAL` of `positionMarginUsd`).
 */
export function guard(a: AccountMargin, grids: PricedGrid[]): GuardFinding[] {
  const out: GuardFinding[] = [];
  if (a.freeUsd < 0) out.push({ kind: "over-allocated", shortUsd: -a.freeUsd });
  if (a.cancelMarginUsd > 0 && a.equityUsd < MARGIN_LOW_FACTOR * a.cancelMarginUsd) out.push({ kind: "margin-low", equityUsd: a.equityUsd, cancelMarginUsd: a.cancelMarginUsd });
  grids.forEach(({ g, priceTicks }, gridIndex) => {
    const budget = g.config.marginBudgetUsd;
    if (!HOLDING.includes(g.status) || priceTicks === null || budget === undefined) return;
    const m = gridMargin(g, priceTicks, budget);
    const maintenanceUsd = MAINTENANCE_OF_INITIAL * m.positionMarginUsd;
    if (m.positionMarginUsd > 0 && m.budgetLeftUsd < maintenanceUsd) out.push({ kind: "grid-over-budget", gridIndex, budgetLeftUsd: m.budgetLeftUsd, maintenanceUsd });
  });
  return out;
}
