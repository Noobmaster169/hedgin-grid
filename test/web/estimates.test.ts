import { describe, expect, it } from "vitest";
import { estimate } from "../../web/src/lib/estimates.js";

const IN = { lower: 69, upper: 72, levels: 12, usdPerOrder: 20, mark: 70.65, makerFee: 0.0001, baseLotsDecimals: 2, maxLeverage: 10 };

describe("estimate", () => {
  it("estimate matches the spec formulas", () => {
    const e = estimate(IN);
    if ("error" in e) throw new Error(e.error);
    expect(e.spacing).toBeCloseTo(0.25, 9);
    expect(e.sizeBase).toBeCloseTo(0.28, 9);
    expect(e.profitPerTrip).toBeCloseTo(0.25 * 0.28 - 0.0001 * 0.28 * (2 * 70.375 + 0.25), 9);
    expect(e.pctPerTrip).toBeCloseTo(e.profitPerTrip / (0.28 * 70.375), 9);
    expect(e.marginNeeded).toBeCloseTo(24, 9);
  });

  it("estimate rejects what buildGrid rejects", () => {
    expect(estimate({ ...IN, levels: 1 })).toEqual({ error: expect.stringMatching(/levels/) });
    expect(estimate({ ...IN, mark: 80 })).toEqual({ error: expect.stringMatching(/outside/) });
    expect(estimate({ ...IN, usdPerOrder: 0.001 })).toEqual({ error: expect.stringMatching(/base lot/) });
    expect(estimate({ ...IN, lower: 72, upper: 69 })).toEqual({ error: expect.stringMatching(/below upper/) });
  });
});
