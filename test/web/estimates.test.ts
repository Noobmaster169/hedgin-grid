import { describe, expect, it } from "vitest";
import { buildGrid, usdPerTick } from "../../src/grid.js";
import { gridMargin } from "../../src/margin.js";
import { estimate } from "../../web/src/lib/estimates.js";

// 69–72, 12 grids ($0.25 apart), $100 at 5x on SOL at 70.65; maker 1 bp, maintenance 2 %
const IN = { lower: 69, upper: 72, levels: 12, investment: 100, leverage: 5, mark: 70.65, makerFee: 0.0001, tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, maintenanceFraction: 0.02 };
const ok = (i = IN) => {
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
    // and the size is buildGrid's: 0.58 SOL = floor(41.67 / 70.65 in 0.01 lots); 7 buys of 0.58 is the worst side
    expect(g.sizeLots).toBe(58);
    expect(est.maxLongBase).toBeCloseTo(7 * 0.58, 9);
    expect(est.initialMarginUsd).toBeCloseTo((7 * 0.58 * 70.65) / 25, 9);
  });
});
