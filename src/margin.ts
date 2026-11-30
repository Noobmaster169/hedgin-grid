import { type GridState, type MarketParams, gridPnl, notionalUsd } from "./grid.js";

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
 * budget liquidation prices, the budgets fit the account's equity (free ≥ 0) and any position held outside the
 * grids stays within the margin set aside for it, the account should be above maintenance, so the real liquidation
 * should be at or beyond these prices. That
 * rests on this module's reading of Phoenix's rules (unrealised profit in full, maintenance from the published risk
 * factors), which `scripts/check-margin.ts` compares with Phoenix's own figures.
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
   * The maintenance margin of the grid's inventory alone, its resting orders left out: |inventory| at the price ×
   * the market's `maintenanceFraction` (0 with no inventory), the maintenance `liqDown`/`liqUp` are solved with.
   * NaN when the market's maintenance is unknown.
   */
  positionMaintenanceUsd: number;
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
    positionMaintenanceUsd: p === 0 ? 0 : m !== undefined ? notionalUsd(mk, priceTicks, Math.abs(p)) * m : Number.NaN,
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

/** How far a budget may be above what is free, and free below zero, before the bot says so: a rounding cent is not a shortfall. */
export const FUNDS_TOLERANCE_USD = 0.01;

/** Whether a budget fits what is free, to the cent (`FUNDS_TOLERANCE_USD`). The bot's Start and the page's form both use it. */
export function fitsFree(budgetUsd: number, freeUsd: number): boolean {
  return budgetUsd <= freeUsd + FUNDS_TOLERANCE_USD;
}

/**
 * Which of a grid's budget liquidation prices falls inside its own range, the lower one first; null when neither.
 * Start refuses such a grid, and the setup form flags it, by this one rule.
 */
export function liqInsideRange(m: { liqDown: number | null; liqUp: number | null }, range: { lower: number; upper: number }): "down" | "up" | null {
  if (m.liqDown !== null && m.liqDown > range.lower) return "down";
  if (m.liqUp !== null && m.liqUp < range.upper) return "up";
  return null;
}

/**
 * Two of Start's rules, also the import's: (4) the budget is at least the margin the grid needs (`requiredMarginUsd`:
 * Phoenix's initial margin for the worst side, at the higher of the mark and that side's average order price), and
 * (5) neither budget liquidation price falls inside the grid's own range. `margin` is `gridMargin` of `g` with
 * `budget`. Null when both hold; else why not, with the numbers.
 */
export function budgetProblem(g: GridState, margin: GridMargin, budget: number): string | null {
  const { maxLeverage, baseLotsDecimals } = g.market;
  const base = (lots: number) => lots / 10 ** baseLotsDecimals;
  const sym = g.config.symbol;
  if (margin.requiredMarginUsd > budget) {
    const long = margin.requiredSide === "long";
    const lots = long ? margin.longLots : margin.shortLots;
    return `this grid needs ${money(margin.requiredMarginUsd)} of initial margin at ${maxLeverage}x, more than its budget of ${money(budget)}: its ${margin.requiredSide} side, ${base(lots)} ${sym} with every ${long ? "buy" : "sell"} filled, valued at ${money(margin.requiredPriceUsd)} (the higher of the mark and that side's average order price). Lower the size or raise the budget.`;
  }
  const { lower, upper } = g.config;
  const fix = "Lower the size, raise the budget or narrow the range.";
  const inside = liqInsideRange(margin, { lower, upper });
  if (inside === "down") return `with its budget of ${money(budget)}, this grid could be liquidated near ${money(margin.liqDown!)}, inside its own range (${lower}–${upper}), if the price falls through every buy. ${fix}`;
  if (inside === "up") return `with its budget of ${money(budget)}, this grid could be liquidated near ${money(margin.liqUp!)}, inside its own range (${lower}–${upper}), if the price rises through every sell. ${fix}`;
  return null;
}

/**
 * The smallest budget, to the cent, that `budgetProblem` accepts for `g` at `priceTicks`, found by trying budgets
 * through `gridMargin` (budget left, and so both liquidation prices, grow with the budget). Null when the market's
 * margin rules are unknown or no budget up to $1e12 does.
 */
export function smallestBudgetUsd(g: GridState, priceTicks: number): number | null {
  const ok = (b: number) => budgetProblem(g, gridMargin(g, priceTicks, b), b) === null;
  const need = gridMargin(g, priceTicks, 1).requiredMarginUsd;
  if (!Number.isFinite(need) || g.market.maintenanceFraction === undefined) return null;
  let hi = Math.max(0.01, Math.ceil(need * 100) / 100);
  while (!ok(hi)) {
    if (hi > 1e12) return null;
    hi *= 2;
  }
  let lo = 0;
  while (hi - lo > 0.005) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  const cents = Math.ceil(hi * 100) / 100;
  return ok(cents) ? cents : Math.ceil(hi * 100 + 1) / 100;
}

/**
 * Whether the grid may start with its budget, checked before anything on the market is cancelled or
 * placed. `priceTicks` is the start mark; `equityUsd` the account's equity on Phoenix (`accountMargin`, or the
 * collateral when the bot has no equity figure); `allocatedUsd` what the other grids' budgets and the margin of the
 * positions outside the grids hold of it (`outsideMarginUsd` of that, 0 or absent when there are none).
 */
export function startCheck(g: GridState, priceTicks: number, a: { equityUsd: number; allocatedUsd: number; outsideMarginUsd?: number }): { ok: true; margin: GridMargin } | { error: string } {
  const budget = g.config.marginBudgetUsd;
  if (budget === undefined || !(budget > 0) || !Number.isFinite(budget)) return { error: "this grid has no margin budget: set how much of the vault's collateral it may use" };
  const { maxLeverage, maintenanceFraction, tierMaxLots, baseLotsDecimals } = g.market;
  if (!maxLeverage || maintenanceFraction === undefined) return { error: `${g.config.symbol}: margin rules unknown (no max leverage or maintenance margin for this market), so the grid's margin and liquidation price can't be checked` };
  const margin = gridMargin(g, priceTicks, budget);
  const base = (lots: number) => lots / 10 ** baseLotsDecimals;
  const sym = g.config.symbol;
  // (2) the top leverage applies up to the first tier's size only
  const worstLots = Math.max(margin.longLots, margin.shortLots);
  if (tierMaxLots !== undefined && worstLots > tierMaxLots) {
    return { error: `this grid can hold ${base(worstLots)} ${sym} on one side, more than the ${base(tierMaxLots)} ${sym} Phoenix allows at its top leverage of ${maxLeverage}x. Lower the size or use fewer levels.` };
  }
  // (3) the budget must fit the equity the other grids' budgets do not hold
  const free = a.equityUsd - a.allocatedUsd;
  if (!fitsFree(budget, free)) {
    const held = (a.outsideMarginUsd ?? 0) > 0 ? "for your grids and for the margin of your other open positions" : "for your grids";
    return { error: `the budget ${money(budget)} is more than the vault has free: the account's equity on Phoenix is about ${money(a.equityUsd)}, ${money(a.allocatedUsd)} is set aside ${held}, ${money(free)} is free. Lower the budget or add margin.` };
  }
  // (4) and (5): the budget covers the margin the grid needs and carries each side to the end of the range
  const problem = budgetProblem(g, margin, budget);
  if (problem) return { error: problem };
  const { stopBelow, stopAbove } = g.config;
  const { liqDown, liqUp } = margin;
  // (6) a stop price only protects if the price reaches it before the liquidation price
  if (stopBelow !== undefined && liqDown !== null && stopBelow <= liqDown) return { error: `the lower stop price ${stopBelow} is at or beyond this grid's budget liquidation price ${money(liqDown)}: the position would be liquidated first. Raise the stop or the budget.` };
  if (stopAbove !== undefined && liqUp !== null && stopAbove >= liqUp) return { error: `the upper stop price ${stopAbove} is at or beyond this grid's budget liquidation price ${money(liqUp)}: the position would be liquidated first. Lower the stop or raise the budget.` };
  return { ok: true, margin };
}

/** A market's position as Phoenix keeps it: signed base lots, and its virtual quote in USD (negative for a long). */
export interface AccountPosition { lots: number; virtualQuoteUsd: number }

/**
 * A grid as the account's totals and the guard see it: its state, its price (null before the first trade or book
 * check) and its market's position on Phoenix (null when unknown). One entry per market.
 */
export interface PricedGrid { g: GridState; priceTicks: number | null; position: AccountPosition | null }

/**
 * A position on a market with no starting, running or halted grid (one kept open after its grid stopped, or
 * one never traded by a grid), as the account read shows it. `market`: its tick and lot size and max leverage
 * (null when the bot does not know the market); `priceTicks`: Phoenix's mark price in the market's ticks, null
 * when it could not be read.
 */
export interface OutsidePosition { symbol: string; market: Pick<MarketParams, "tickSize" | "baseLotsDecimals" | "maxLeverage"> | null; lots: number; virtualQuoteUsd: number; priceTicks: number | null }

/**
 * The account's totals over its grids and the positions outside them.
 * - `equityUsd`: the collateral plus Phoenix's own unrealised P&L (its virtual quote + its lots at the price) of
 *   each grid entry with a price and a position, and of each priced outside position. Independent of how P&L is
 *   accounted.
 * - `allocatedUsd`: what the starting, running and halted grids' budgets hold now, each one's budget left (budget
 *   plus everything it made or lost, floating included), plus `outsideMarginUsd`. A halted grid keeps its budget
 *   set aside until it is stopped.
 * - `outsideMarginUsd`: the initial margin of the priced outside positions (|lots| at the price ÷ max leverage),
 *   held for them as a grid's budget is held for it. `outsideUnpriced`: the symbols of outside positions with no
 *   price or no margin rules; their P&L and margin are in no figure, so equity and free are then not known.
 * - A grid with no live price (before its first trade or book check, a halted grid after a restart, a failed
 *   resume) is valued at its own empty level's price, on both sides: that leaves free exact (its floating P&L
 *   cancels between equity and set aside) and makes equity, its budget left and the margins approximate until a
 *   price arrives. A grid that could not be loaded (a failed resume) keeps the stand-in price until its Stop loads it.
 * - `freeUsd`: equity − the grids' budgets left − the outside positions' margin. The grids' own trading does not
 *   move it. It changes when collateral is added or withdrawn, a grid starts or stops, a position held on a grid's
 *   market before that grid started gains or loses, or an outside position gains or loses (by its P&L change minus
 *   its margin change); fees and funding aside.
 * - `initialMarginUsd`: what Phoenix reserves for the starting, running and halted grids that have a price (one
 *   whose market's margin rules are unknown adds 0) and for the priced outside positions; cancel and maintenance
 *   margins are Phoenix's fractions of it.
 */
export interface AccountMargin { collateralUsd: number; allocatedUsd: number; freeUsd: number; equityUsd: number; initialMarginUsd: number; cancelMarginUsd: number; maintenanceMarginUsd: number; outsideMarginUsd: number; outsideUnpriced: string[] }

const HOLDING: readonly GridState["status"][] = ["starting", "running", "halted"];

export function accountMargin(grids: PricedGrid[], collateralUsd: number, outside: OutsidePosition[] = []): AccountMargin {
  let allocated = 0;
  let unrealised = 0;
  let initial = 0;
  for (const { g, priceTicks, position } of grids) {
    const budget = g.config.marginBudgetUsd ?? 0;
    // without a live price the grid's own empty level (where the market last was for it) stands in, on both sides
    const ticks = priceTicks ?? g.levelTicks?.[g.e] ?? null;
    if (ticks === null) {
      // an unreadable state with no levels: its whole budget is counted as held, nothing as gained or lost
      if (HOLDING.includes(g.status)) allocated += budget;
      continue;
    }
    if (HOLDING.includes(g.status)) allocated += gridMargin(g, ticks, budget).budgetLeftUsd;
    if (position) unrealised += position.virtualQuoteUsd + notionalUsd(g.market, ticks, position.lots);
    if (!HOLDING.includes(g.status)) continue;
    const im = gridMargin(g, ticks, budget).initialMarginUsd;
    if (Number.isFinite(im)) initial += im;
  }
  let outsideMargin = 0;
  const unpriced: string[] = [];
  for (const o of outside) {
    if (!o.market || o.priceTicks === null || !(o.priceTicks > 0) || !o.market.maxLeverage) {
      unpriced.push(o.symbol);
      continue;
    }
    unrealised += o.virtualQuoteUsd + notionalUsd(o.market, o.priceTicks, o.lots);
    outsideMargin += notionalUsd(o.market, o.priceTicks, Math.abs(o.lots)) / o.market.maxLeverage;
  }
  initial += outsideMargin;
  allocated += outsideMargin;
  const equityUsd = collateralUsd + unrealised;
  return {
    collateralUsd,
    allocatedUsd: allocated,
    freeUsd: equityUsd - allocated,
    equityUsd,
    initialMarginUsd: initial,
    cancelMarginUsd: CANCEL_OF_INITIAL * initial,
    maintenanceMarginUsd: MAINTENANCE_OF_INITIAL * initial,
    outsideMarginUsd: outsideMargin,
    outsideUnpriced: unpriced,
  };
}

/**
 * The largest budget `g` can take, alone on the account with no other position, that leaves `accountMargin`'s free at
 * $0: free = equity − budget left, and budget left = budget − fees + funding + cash + inventory × price = budget + the
 * grid's net P&L (`gridPnl(g, priceTicks).totalUsd`), so the budget is `equityUsd` − that net P&L, both at
 * `priceTicks`. Not the collateral − net P&L: equity holds Phoenix's unrealised P&L of the position too. The fees and
 * funding are the grid's own figures (what the bot books), so free is $0 whatever Phoenix charged.
 */
export function largestBudgetUsd(g: GridState, priceTicks: number, equityUsd: number): number {
  return equityUsd - gridPnl(g, priceTicks).totalUsd;
}

/** `margin-low` when the account's equity is below this many times its cancel margin. */
export const MARGIN_LOW_FACTOR = 1.25;

/** What the account guard finds; `gridIndex` is the grid's place in the list given to `guard`. */
export type GuardFinding = { kind: "over-allocated"; shortUsd: number } | { kind: "margin-low"; equityUsd: number; cancelMarginUsd: number } | { kind: "grid-over-budget"; gridIndex: number; budgetLeftUsd: number; maintenanceUsd: number };

/**
 * The account guard, on the totals `a` of `grids`. Pure; it stops nothing. `over-allocated`: the budgets and the
 * outside positions' margin no longer fit the account's equity (not while an outside position is unpriced: the
 * shortfall would be a number the bot does not know). `margin-low`: equity within a quarter of the cancel margin (below it Phoenix cancels every
 * order of the account). `grid-over-budget`: a starting, running or halted grid with a price and an inventory
 * whose budget left is below its inventory's maintenance margin at the market's own maintenance fraction
 * (`positionMaintenanceUsd`): it turns on exactly at the grid's budget liquidation price.
 */
export function guard(a: AccountMargin, grids: PricedGrid[]): GuardFinding[] {
  const out: GuardFinding[] = [];
  if (a.outsideUnpriced.length === 0 && a.freeUsd < -FUNDS_TOLERANCE_USD) out.push({ kind: "over-allocated", shortUsd: -a.freeUsd });
  if (a.cancelMarginUsd > 0 && a.equityUsd < MARGIN_LOW_FACTOR * a.cancelMarginUsd) out.push({ kind: "margin-low", equityUsd: a.equityUsd, cancelMarginUsd: a.cancelMarginUsd });
  grids.forEach(({ g, priceTicks }, gridIndex) => {
    const budget = g.config.marginBudgetUsd;
    if (!HOLDING.includes(g.status) || priceTicks === null || budget === undefined) return;
    const m = gridMargin(g, priceTicks, budget);
    const maintenanceUsd = m.positionMaintenanceUsd;
    if (maintenanceUsd > 0 && m.budgetLeftUsd < maintenanceUsd) out.push({ kind: "grid-over-budget", gridIndex, budgetLeftUsd: m.budgetLeftUsd, maintenanceUsd });
  });
  return out;
}
