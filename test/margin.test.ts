import { describe, expect, it } from "vitest";
import { type GridConfig, type GridState, type MarketParams, applyFill, buildGrid, gridPnl } from "../src/grid.js";
import { allocatedUsd, gridMargin, startCheck } from "../src/margin.js";

// SOL-like: $0.01 ticks, 100 lots a SOL, 25x, 2% maintenance (Phoenix's 50% of initial at 25x).
// Grid 90–110, 20 levels, $500 an order at a 100.3 mark → 498 lots an order, 10 buys at 90…99, 10 sells at 101…110.
const M: MarketParams = { tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, maintenanceFraction: 0.02 };
const T = (usd: number) => Math.round(usd * 100);
const CFG: GridConfig = { symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 500, marginBudgetUsd: 2000 };
const grid = (over: Partial<GridConfig> = {}, market: MarketParams = M): GridState => {
  const g = buildGrid({ ...CFG, ...over }, market, 100.3, 0);
  if ("error" in g) throw new Error(g.error);
  return g;
};
const fill = (g: GridState, usd: number, side: "buy" | "sell", seq: string) => applyFill(g, { seq, priceTicks: T(usd), lots: g.sizeLots, side }).state;

const g = grid();
const m = gridMargin(g, T(100.3), 2000);

describe("gridMargin", () => {
  it("builds the example grid the numbers below assume", () => {
    expect(g.sizeLots).toBe(498);
    expect(Object.values(g.resting).filter((r) => r.side === "buy").map((r) => r.priceTicks / 100)).toEqual([90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
    expect(Object.values(g.resting).filter((r) => r.side === "sell").map((r) => r.priceTicks / 100)).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
  });

  it("worst case is every order of one side", () => {
    expect(m.longLots).toBe(4980);
    expect(m.shortLots).toBe(4980);
  });

  it("initial margin is Phoenix's: worst-side quantity at the price, over max leverage", () => expect(m.initialMarginUsd).toBeCloseTo((49.8 * 100.3) / 25, 6)); // 199.80

  it("required margin is the worst side at the higher of the price and its average order price, over max leverage", () => {
    // sells average 105.5, above the 100.3 mark: 49.8 × 105.5 ÷ 25 = 210.156; buys: 49.8 × 100.3 ÷ 25 = 199.80
    expect(m.requiredMarginUsd).toBeCloseTo((49.8 * 105.5) / 25, 9);
    expect(gridMargin(g, T(108), 2000).requiredMarginUsd).toBeCloseTo((49.8 * 108) / 25, 9); // the price above the average
  });

  it("budget liquidation prices of a fresh grid", () => {
    expect(m.liqDown).toBeCloseTo((4.98 * 945 - 2000) / (49.8 * 0.98), 6); // 55.45
    expect(m.liqUp).toBeCloseTo((2000 + 4.98 * 1055) / (49.8 * 1.02), 6); // 142.80
    expect(m.liqDown!).toBeCloseTo(55.45, 2);
    expect(m.liqUp!).toBeCloseTo(142.8, 2);
  });

  it("budget left of a fresh grid is its budget, and leverage is its largest side over the budget", () => {
    expect(m.budgetLeftUsd).toBeCloseTo(2000, 9);
    expect(m.leverage).toBeCloseTo((49.8 * 100.3) / 2000, 9);
  });

  it("a fill does not move the budget liquidation price (fees aside): the cost just moved from orders to inventory", () => {
    const after = fill(g, 99, "buy", "a");
    const m1 = gridMargin(after, T(99), 2000);
    expect(m1.longLots).toBe(4980);
    expect(m1.liqDown!).toBeCloseTo(m.liqDown!, 9);
  });

  it("a completed round trip moves both liquidation prices away by its profit", () => {
    const trip = fill(fill(g, 99, "buy", "a"), 100, "sell", "b");
    expect(trip.roundTrips).toBe(1);
    const mt = gridMargin(trip, T(100), 2000);
    const profit = 4.98; // 498 lots, $1 apart
    expect(mt.liqDown).toBeCloseTo(m.liqDown! - profit / (49.8 * 0.98), 6);
    expect(mt.liqUp).toBeCloseTo(m.liqUp! + profit / (49.8 * 1.02), 6);
  });

  it("fees and funding paid come out of the budget left", () => {
    const paid = { ...g, feesUsd: 3, fundingUsd: -2 };
    const mp = gridMargin(paid, T(100.3), 2000);
    expect(mp.budgetLeftUsd).toBeCloseTo(1995, 9);
    expect(mp.liqDown).toBeCloseTo((4.98 * 945 - 1995) / (49.8 * 0.98), 6);
    expect(mp.liqUp).toBeCloseTo((1995 + 4.98 * 1055) / (49.8 * 1.02), 6);
  });

  it("budget left is the budget plus the grid's total P&L at that price", () => {
    const g2 = { ...fill(fill(grid({}, { ...M, makerFee: 0.0001 }), 99, "buy", "a"), 98, "buy", "b"), fundingUsd: -1.5 };
    const m2 = gridMargin(g2, T(97), 2000);
    expect(m2.budgetLeftUsd).toBeCloseTo(2000 + gridPnl(g2, T(97)).totalUsd, 9);
    expect(m2.budgetLeftUsd).toBeLessThan(2000);
  });

  it("a short inventory nets against the resting buys: the long worst case stays the grid's lower half", () => {
    const s = fill(g, 101, "sell", "a");
    expect(gridPnl(s, null).positionLots).toBe(-498);
    const ms = gridMargin(s, T(101), 2000);
    expect(ms.longLots).toBe(4980); // 11 resting buys (90…100) less the 498 short
    expect(ms.shortLots).toBe(4980); // the short plus 9 resting sells
    expect(ms.liqDown).toBeCloseTo((4.98 * 1045 - (2000 + 4.98 * 101)) / (49.8 * 0.98), 6);
  });

  it("the real numbers: six 2.77 SOL sells at a 71.90 mark and 25x reserve $47.80, as Phoenix reported", () => {
    const live = buildGrid({ symbol: "SOL", lower: 68, upper: 78, levels: 10, usdPerOrder: 199.3, marginBudgetUsd: 500 }, M, 71.9, 0);
    if ("error" in live) throw new Error(live.error);
    expect(live.sizeLots).toBe(277);
    const liveLike = gridMargin(live, T(71.9), 500);
    expect(liveLike.shortLots).toBe(6 * 277);
    expect(liveLike.longLots).toBe(4 * 277);
    expect(liveLike.initialMarginUsd).toBeCloseTo(47.8, 1);
  });

  it("no liquidation below when the budget covers every buy", () => {
    expect(gridMargin(g, T(100.3), 5000).liqDown).toBeNull();
  });
});

describe("startCheck", () => {
  const a = { collateralUsd: 5000, allocatedUsd: 0 };

  it("refuses a budget larger than what is unallocated, naming collateral, set aside and free", () => {
    const r = startCheck(g, T(100.3), { collateralUsd: 2500, allocatedUsd: 1000 });
    expect(r).toEqual({ error: expect.stringContaining("$2000.00") });
    const msg = (r as { error: string }).error;
    expect(msg).toContain("the vault has $2500.00 on Phoenix, $1000.00 is set aside for the running grids, $1500.00 is free");
  });

  it("refuses when the worst side's initial margin exceeds the budget", () => {
    // the sells: 49.8 SOL at their 105.5 average (above the 100.3 mark) ÷ 25 = $210.16
    const r = startCheck(grid({ marginBudgetUsd: 205 }), T(100.3), a);
    expect(r).toEqual({ error: expect.stringMatching(/initial margin/) });
    expect((r as { error: string }).error).toContain("$210.16");
    expect((r as { error: string }).error).toContain("$205.00");
    expect((r as { error: string }).error).toContain("25x");
    // 211 clears the margin check; its liquidation price (92.11) is then inside the range, a different refusal
    expect(startCheck(grid({ marginBudgetUsd: 211 }), T(100.3), a)).not.toEqual({ error: expect.stringMatching(/initial margin/) });
  });

  it("refuses a liquidation price inside the range", () => {
    // (4706.10 − 300) ÷ (49.8 × 0.98) = 90.28, above the 90 floor
    const r = startCheck(grid({ marginBudgetUsd: 300 }), T(100.3), a);
    expect(r).toEqual({ error: expect.stringMatching(/liquidated near \$90\.28.*inside its own range/) });
  });

  it("refuses a stop price beyond its side's liquidation price", () => {
    expect(startCheck(grid({ stopBelow: 55 }), T(100.3), a)).toEqual({ error: expect.stringMatching(/lower stop price 55 .*\$55\.45.*liquidated first/) });
    expect(startCheck(grid({ stopBelow: 56 }), T(100.3), a)).toHaveProperty("ok", true);
    expect(startCheck(grid({ stopAbove: 143 }), T(100.3), a)).toEqual({ error: expect.stringMatching(/upper stop price 143 .*\$142\.80.*liquidated first/) });
    expect(startCheck(grid({ stopAbove: 142 }), T(100.3), a)).toHaveProperty("ok", true);
  });

  it("refuses a size above the market's top leverage tier", () => {
    const r = startCheck(grid({}, { ...M, tierMaxLots: 4000 }), T(100.3), a);
    expect(r).toEqual({ error: expect.stringMatching(/49\.8 .*40 .*25x/) });
    expect(startCheck(grid({}, { ...M, tierMaxLots: 4980 }), T(100.3), a)).toHaveProperty("ok", true);
  });

  it("refuses a grid with no budget, and a market whose margin rules are unknown", () => {
    expect(startCheck(grid({ marginBudgetUsd: undefined }), T(100.3), a)).toEqual({ error: expect.stringMatching(/budget/) });
    expect(startCheck(grid({ marginBudgetUsd: 0 }), T(100.3), a)).toEqual({ error: expect.stringMatching(/budget/) });
    expect(startCheck(grid({}, { tickSize: 100, baseLotsDecimals: 2 }), T(100.3), a)).toEqual({ error: expect.stringMatching(/margin rules unknown/) });
    expect(startCheck(grid({}, { ...M, maintenanceFraction: undefined }), T(100.3), a)).toEqual({ error: expect.stringMatching(/margin rules unknown/) });
  });

  it("passes the fresh grid above with $2,000 of $5,000 free", () => {
    const r = startCheck(g, T(100.3), { collateralUsd: 5000, allocatedUsd: 3000 });
    expect(r).toEqual({ ok: true, margin: m });
  });
});

it("allocated is budget + matched − fees + funding, and ignores floating", () => {
  const trip = fill(fill(g, 99, "buy", "a"), 100, "sell", "b");
  const open = fill({ ...trip, feesUsd: 2, fundingUsd: -1 }, 99, "buy", "c"); // an open buy: floating, not collateral
  expect(allocatedUsd(open)).toBeCloseTo(2000 + 4.98 - 2 - 1, 9);
  expect(allocatedUsd({ ...open, cashUsd: open.cashUsd - 100 })).toBeCloseTo(2000 + 4.98 - 2 - 1, 9);
  expect(allocatedUsd({ ...g, config: { ...g.config, marginBudgetUsd: undefined } })).toBe(0);
});
