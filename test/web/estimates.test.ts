import { describe, expect, it } from "vitest";
import { buildGrid, usdPerTick, withOpening } from "../../src/grid.js";
import { gridMargin, startCheck } from "../../src/margin.js";
import { type EstimateInput, estimate, fundsProblem } from "../../web/src/lib/estimates.js";

// 69–72, 12 grids ($0.25 apart), $100 at 5x on SOL at 70.65; maker 1 bp, maintenance 2 %
const IN = { lower: 69, upper: 72, levels: 12, investment: 100, leverage: 5, mark: 70.65, makerFee: 0.0001, tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, maintenanceFraction: 0.02 };
const ok = (i: EstimateInput = IN) => {
  const e = estimate(i);
  if ("error" in e) throw new Error(e.error);
  return e;
};

describe("estimate (investment × leverage, as on a CEX)", () => {
  it("sizes each order from investment × leverage ÷ grids", () => {
    const e = ok();
    expect(e.usdPerOrder).toBeCloseTo((100 * 5) / 12, 9);
    expect(e.sizeBase).toBeCloseTo(0.58, 9); // floor(41.67 / 70.65 in 0.01 lots)
    expect(e.spacing).toBeCloseTo(0.25, 9);
    expect(e.buyOrders).toBe(7); // 69.00 … 70.50; 70.75 is nearest the price and stays empty
    expect(e.sellOrders).toBe(5); // 71.00 … 72.00
  });

  it("profit per grid is a range: smallest at the top of the range, largest at the bottom", () => {
    const e = ok();
    const at = (p: number) => (0.25 * 0.58 - 0.0001 * 0.58 * (2 * p + 0.25)) / (0.58 * p);
    expect(e.pctPerTripMax).toBeCloseTo(at(69), 9);
    expect(e.pctPerTripMin).toBeCloseTo(at(71.75), 9);
    expect(e.profitPerTrip).toBeGreaterThan(0);
  });

  it("estimates the liquidation price if price runs through every buy, or every sell", () => {
    const e = ok();
    const longQ = 7 * 0.58, longE = 69.75, shortQ = 5 * 0.58, shortE = 71.5;
    expect(e.liqDown).toBeCloseTo((longQ * longE - 100) / (longQ * (1 - 0.02)), 6);
    expect(e.liqUp).toBeCloseTo((100 + shortQ * shortE) / (shortQ * (1 + 0.02)), 6);
    expect(e.liqInsideRange).toBe(false);
  });

  it("flags a liquidation price inside the range", () => {
    // $50–$90 at 25x: a crash through all six buys (avg $58.33) liquidates near $53.7, above the $50 floor
    const e = ok({ ...IN, lower: 50, upper: 90, investment: 100, leverage: 25 });
    expect(e.liqDown).toBeGreaterThan(50);
    expect(e.liqInsideRange).toBe(true);
  });

  it("rejects what the bot would reject, and leverage outside 1–max", () => {
    expect(estimate({ ...IN, levels: 1 })).toEqual({ error: expect.stringMatching(/grids/) });
    expect(estimate({ ...IN, mark: 80 })).toEqual({ error: expect.stringMatching(/outside/) });
    expect(estimate({ ...IN, investment: 0 })).toEqual({ error: expect.stringMatching(/Investment/) });
    expect(estimate({ ...IN, leverage: 30 })).toEqual({ error: expect.stringMatching(/Leverage/) });
    expect(estimate({ ...IN, investment: 0.01, leverage: 1 })).toEqual({ error: expect.stringMatching(/smallest order/) });
  });

  it("the setup form's liquidation prices, margin and size are gridMargin's for the same grid", () => {
    const est = ok();
    const market = { tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, maxLeverage: 25, maintenanceFraction: 0.02 };
    const g = buildGrid({ symbol: "SOL", lower: 69, upper: 72, levels: 12, usdPerOrder: (100 * 5) / 12, marginBudgetUsd: 100 }, market, 70.65, 0);
    if ("error" in g) throw new Error(g.error);
    const m = gridMargin(g, Math.round(70.65 / usdPerTick(market)), 100);
    expect(m.liqDown).not.toBeNull();
    expect(m.liqUp).not.toBeNull();
    expect(est.liqDown).toBeCloseTo(m.liqDown!, 9);
    expect(est.liqUp).toBeCloseTo(m.liqUp!, 9);
    expect(est.initialMarginUsd).toBeCloseTo(m.initialMarginUsd, 9);
    expect(est.sizeBase).toBe(g.sizeLots / 100);
    expect(est.maxLongBase).toBe(m.longLots / 100);
    expect(est.maxShortBase).toBe(m.shortLots / 100);
    expect(est.leverageUsed).toBeCloseTo(m.leverage, 9);
    // the max position's value is at the mark: 4.06 SOL × 70.65, 2.9 SOL × 70.65
    expect(est.maxLongUsd).toBeCloseTo(4.06 * 70.65, 9);
    expect(est.maxShortUsd).toBeCloseTo(2.9 * 70.65, 9);
    // and the size is buildGrid's: 0.58 SOL = floor(41.67 / 70.65 in 0.01 lots); 7 buys of 0.58 is the worst side
    expect(g.sizeLots).toBe(58);
    expect(est.maxLongBase).toBeCloseTo(7 * 0.58, 9);
    expect(est.initialMarginUsd).toBeCloseTo((7 * 0.58 * 70.65) / 25, 9);
    expect(est.requiredMarginUsd).toBeCloseTo(m.requiredMarginUsd, 9);
  });

  // The margin and size rules for the same grid as test/margin.test.ts: 90–110, 20 levels, 498 lots, mark 100.3, 25x
  const T = (usd: number) => Math.round(usd * 100);
  const MARGIN_IN = { ...IN, lower: 90, upper: 110, levels: 20, mark: 100.3, makerFee: 0, maxLeverage: 25, maintenanceFraction: 0.02 };
  const model = (i: typeof MARGIN_IN) => {
    const market = { tickSize: 100, baseLotsDecimals: 2, makerFee: 0, maxLeverage: 25, maintenanceFraction: 0.02 };
    const g = buildGrid({ symbol: "SOL", lower: i.lower, upper: i.upper, levels: i.levels, usdPerOrder: (i.investment * i.leverage) / i.levels, marginBudgetUsd: i.investment }, market, i.mark, 0);
    if ("error" in g) throw new Error(g.error);
    return { g, m: gridMargin(g, Math.round(i.mark / usdPerTick(market)), i.investment) };
  };

  it("required margin is gridMargin's: the brief's grid needs $210.16 at 25x", () => {
    // $400 × 25 ÷ 20 = $500 an order: the same 498-lot grid. (It cannot be made with a $205 investment: that
    // would take 49x, above the market's 25x, so the leverage check refuses it first.)
    const i = { ...MARGIN_IN, investment: 400, leverage: 25 };
    const est = ok(i);
    const { g, m } = model(i);
    expect(g.sizeLots).toBe(498);
    expect(est.requiredMarginUsd).toBeCloseTo(m.requiredMarginUsd, 9);
    expect(est.requiredMarginUsd).toBeCloseTo((49.8 * 105.5) / 25, 9);
    expect(estimate({ ...i, investment: 205, leverage: (400 * 25) / 205 })).toEqual({ error: expect.stringMatching(/Leverage/) });
  });

  it("refuses an investment below the margin the grid needs, as Start would, naming it", () => {
    // the price at the bottom of 100–120: all 20 sells (avg 110.5) rest above it; $400 × 25 ÷ 20 = $500 → 498 lots
    // 99.6 × 110.5 ÷ 25 = $440.23 > $400
    const tight = { ...MARGIN_IN, lower: 100, upper: 120, investment: 400, leverage: 25 };
    expect(model(tight).m.requiredMarginUsd).toBeCloseTo((99.6 * 110.5) / 25, 9);
    // and Start refuses the same grid, with the same number
    expect(startCheck(model(tight).g, T(100.3), { equityUsd: 1e6, allocatedUsd: 0 })).toEqual({ error: expect.stringContaining("needs $440.23 of initial margin at 25x, more than its budget of $400.00: its short side, 99.6 SOL with every sell filled, valued at $110.50") });
    expect(estimate(tight)).toEqual({ error: "Investment is below the margin this grid needs: $440.23 at 25x leverage on a 25x market. Lower the leverage." });
    // $450 at 22x: 493 lots, 98.6 × 110.5 ÷ 25 = $435.81 ≤ $450
    const fits = { ...tight, investment: 450, leverage: 22 };
    const est = ok(fits);
    expect(est.requiredMarginUsd).toBeCloseTo(model(fits).m.requiredMarginUsd, 9);
    expect(est.requiredMarginUsd).toBeLessThanOrEqual(450);
  });

  it("Available is what is free: an investment above it is an error naming the free amount", () => {
    const account = { equityUsd: 1000, allocatedUsd: 700.5, freeUsd: 299.5 };
    expect(fundsProblem(299.5, account)).toBeNull();
    expect(fundsProblem(300, account)).toBe("Investment is more than the $299.50 that is free. $700.50 of the account's $1,000.00 equity is set aside for your grids.");
    // before the bot has read the vault the page can't tell: Start reads it and checks
    expect(fundsProblem(10, { equityUsd: null, allocatedUsd: 0, freeUsd: null })).toBeNull();
    expect(fundsProblem(Number.NaN, account)).toBeNull();
    expect(fundsProblem(10, { equityUsd: 1000, allocatedUsd: 1000, freeUsd: 0 })).toBe("Nothing is free: $1,000.00 of the account's $1,000.00 equity is set aside for your grids.");
    expect(fundsProblem(10, { equityUsd: 900, allocatedUsd: 1000, freeUsd: -100 })).toBe("Nothing is free: $1,000.00 of the account's $900.00 equity is set aside for your grids.");
    // the bot's own test, to the cent: the free amount as shown fits, on the page as at Start
    const exact = { equityUsd: 1008.12, allocatedUsd: 436.00004249308535, freeUsd: 1008.12 - 436.00004249308535 };
    expect(fundsProblem(572.12, exact)).toBeNull();
    expect(fundsProblem(exact.freeUsd, exact)).toBeNull();
    expect(fundsProblem(572.14, exact)).toBe("Investment is more than the $572.12 that is free. $436.00 of the account's $1,008.12 equity is set aside for your grids.");
  });
});

describe("estimate of a long or short grid", () => {
  const LONG = { ...IN, mode: "long" as const, takerFee: 0.0005 };
  it("a long grid opens one order per sell above the price, bought at the mark", () => {
    const e = ok(LONG);
    expect(e.opening).toEqual({ side: "buy", base: expect.closeTo(5 * 0.58, 9), usd: expect.closeTo(5 * 0.58 * 70.65, 6) });
    expect(e.maxLongBase).toBeCloseTo(12 * 0.58, 9);
    expect(e.maxShortBase).toBe(0);
    expect(e.requiredMarginUsd).toBeGreaterThan(ok().requiredMarginUsd);
  });
  it("a short grid sells one order per buy below the price", () => {
    const e = ok({ ...LONG, mode: "short" });
    expect(e.opening).toEqual({ side: "sell", base: expect.closeTo(7 * 0.58, 9), usd: expect.closeTo(7 * 0.58 * 70.65, 6) });
    expect(e.maxLongBase).toBe(0);
  });
  it("a neutral grid, or one with no mode, opens nothing", () => {
    expect(ok().opening).toBeNull();
    expect(ok({ ...IN, mode: "neutral" as const }).opening).toBeNull();
  });
  it("the margin is Start's: the grid with its opening booked at the mark", () => {
    const market = { tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, maxLeverage: 25, maintenanceFraction: 0.02 };
    const g = buildGrid({ symbol: "", mode: "long", lower: 69, upper: 72, levels: 12, usdPerOrder: (100 * 5) / 12, marginBudgetUsd: 100 }, market, 70.65, 0);
    if ("error" in g) throw new Error(g.error);
    const ticks = Math.round(70.65 / usdPerTick(market));
    const m = gridMargin(withOpening(g, ticks, 0.0005), ticks, 100);
    const e = ok(LONG);
    expect(e.liqDown).toBeCloseTo(m.liqDown!, 9);
    expect(e.requiredMarginUsd).toBeCloseTo(m.requiredMarginUsd, 9);
  });
});
