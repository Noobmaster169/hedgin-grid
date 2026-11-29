import { describe, expect, it } from "vitest";
import { type GridConfig, buildGrid } from "../src/grid.js";
import { startRisk } from "../src/risk.js";

// SOL-like: $0.01 ticks, 25x max leverage, 2% maintenance. Grid 90–110, 20 levels, mark 100.3 → 10 buys, 10 sells
const M = { tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, maintenanceFraction: 0.02 };
const grid = (over: Partial<GridConfig> = {}) => {
  const g = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 500, ...over }, M, 100.3, 0);
  if ("error" in g) throw new Error(g.error);
  return g;
};

describe("startRisk", () => {
  it("passes a grid the collateral carries to both ends of its range", () => {
    // ~$4,700 a side; liquidation far outside 90–110 with $2,000 behind it
    const r = startRisk(grid(), 2_000);
    if ("error" in r) throw new Error(r.error);
    expect(r.liqDown).not.toBeNull();
    expect(r.liqDown!).toBeLessThan(90);
    expect(r.liqUp!).toBeGreaterThan(110);
  });

  it("refuses when the collateral can't open one full side at max leverage", () => {
    // ~$5,200 of sells needs ~$209 at 25x
    expect(startRisk(grid(), 150)).toEqual({ error: expect.stringMatching(/not enough collateral/) });
  });

  it("refuses when a full side would be liquidated inside the range", () => {
    const r = startRisk(grid(), 300);
    expect(r).toEqual({ error: expect.stringMatching(/liquidated near .* inside its own range/) });
  });

  it("refuses a stop price that sits beyond the liquidation price it should prevent", () => {
    const ok = startRisk(grid(), 1_000);
    if ("error" in ok) throw new Error(ok.error);
    const beyond = Math.floor(ok.liqDown! - 1);
    expect(startRisk(grid({ stopBelow: beyond }), 1_000)).toEqual({ error: expect.stringMatching(/lower stop price .* liquidated first/) });
    expect(startRisk(grid({ stopBelow: Math.ceil(ok.liqDown! + 0.5) }), 1_000)).toHaveProperty("ok");
    expect(startRisk(grid({ stopAbove: Math.ceil(ok.liqUp! + 1) }), 1_000)).toEqual({ error: expect.stringMatching(/upper stop price .* liquidated first/) });
  });

  it("does not judge a market whose margin rules are unknown", () => {
    const g = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 500 }, { tickSize: 100, baseLotsDecimals: 2 }, 100.3, 0);
    if ("error" in g) throw new Error(g.error);
    expect(startRisk(g, 1)).toEqual({ ok: true, liqDown: null, liqUp: null });
  });
});
