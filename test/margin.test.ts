import { describe, expect, it } from "vitest";
import { type GridConfig, type GridState, type MarketParams, applyFill, buildGrid, gridPnl } from "../src/grid.js";
import { CANCEL_OF_INITIAL, FUNDS_TOLERANCE_USD, MAINTENANCE_OF_INITIAL, MARGIN_LOW_FACTOR, accountMargin, fitsFree, gridMargin, guard, startCheck } from "../src/margin.js";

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

  it("no liquidation above when budget left plus the sells is not positive", () => {
    expect(gridMargin(g, T(100.3), -6000).liqUp).toBeNull(); // −6000 + 5253.90 < 0
  });

  describe("a stopped or halted grid: its orders were cancelled, only its inventory counts", () => {
    const bought = fill(g, 99, "buy", "a"); // long 498 lots bought at 99, cash −493.02; the 20 resting entries kept

    it("closed: nothing left on either side; budget left is what the round trip left", () => {
      // closed at 97: cash −493.02 + 483.06 = −9.96
      const closed: GridState = { ...bought, status: "stopped", closed: true, cashUsd: bought.cashUsd + 4.98 * 97 };
      expect(Object.keys(closed.resting).length).toBe(20);
      const mc = gridMargin(closed, T(97), 2000);
      expect([mc.longLots, mc.shortLots, mc.initialMarginUsd, mc.requiredMarginUsd]).toEqual([0, 0, 0, 0]);
      expect(mc.liqDown).toBeNull();
      expect(mc.liqUp).toBeNull();
      expect(mc.budgetLeftUsd).toBeCloseTo(1990.04, 9);
    });

    for (const status of ["stopped", "halted"] as const) {
      it(`${status} with its inventory kept: the long side is that inventory alone`, () => {
        const kept: GridState = { ...bought, status };
        const mk = gridMargin(kept, T(99), 100);
        expect(mk.longLots).toBe(498);
        expect(mk.shortLots).toBe(0);
        expect(mk.liqUp).toBeNull();
        expect(mk.initialMarginUsd).toBeCloseTo((4.98 * 99) / 25, 9);
        // the rule: at x, budget left = 100 − 493.02 + 4.98·x; maintenance = 0.02 · 4.98·x; equal at
        // x = (493.02 − 100) ÷ (4.98 × 0.98)
        const x = (4.98 * 99 - 100) / (4.98 * (1 - 0.02));
        expect(100 - 4.98 * 99 + 4.98 * x).toBeCloseTo(0.02 * 4.98 * x, 9);
        expect(mk.liqDown).toBeCloseTo(x, 9); // ≈ 80.53
        // a budget that covers the whole inventory leaves no liquidation price
        expect(gridMargin(kept, T(99), 2000).liqDown).toBeNull();
      });
    }
  });
});

describe("startCheck", () => {
  const a = { equityUsd: 5000, allocatedUsd: 0 };

  it("refuses a budget larger than what is unallocated, naming the equity, set aside and free", () => {
    const r = startCheck(g, T(100.3), { equityUsd: 2500, allocatedUsd: 1000 });
    expect(r).toEqual({ error: expect.stringContaining("$2000.00") });
    const msg = (r as { error: string }).error;
    expect(msg).toContain("the account's equity on Phoenix is about $2500.00, $1000.00 is set aside for your grids, $1500.00 is free");
  });

  it("refuses when the worst side's initial margin exceeds the budget", () => {
    // the sells: 49.8 SOL at their 105.5 average (above the 100.3 mark) ÷ 25 = $210.16
    const r = startCheck(grid({ marginBudgetUsd: 205 }), T(100.3), a);
    expect(r).toEqual({ error: expect.stringMatching(/initial margin/) });
    expect((r as { error: string }).error).toContain("$210.16");
    expect((r as { error: string }).error).toContain("$205.00");
    expect((r as { error: string }).error).toContain("25x");
    expect((r as { error: string }).error).toContain("its short side, 49.8 SOL with every sell filled, valued at $105.50");
    // 211 clears the margin check; its liquidation price (4706.10 − 211) ÷ (49.8 × 0.98) = 92.11 is then inside the range
    expect(startCheck(grid({ marginBudgetUsd: 211 }), T(100.3), a)).toEqual({
      error: "with its budget of $211.00, this grid could be liquidated near $92.11, inside its own range (90–110), if the price falls through every buy. Lower the size, raise the budget or narrow the range.",
    });
  });

  it("names the side the required margin comes from, even when it holds fewer lots", () => {
    // 1–101, 5 levels, mark 52 → empty level 61; 10 SOL an order: 3 buys (1, 21, 41), 2 sells (81, 101)
    // long: 30 SOL at the 52 mark (above the buys' 21 average) ÷ 25 = $62.40; short: 20 SOL at their 91 average ÷ 25 = $72.80
    const p = buildGrid({ symbol: "SOL", lower: 1, upper: 101, levels: 5, usdPerOrder: 520, marginBudgetUsd: 70 }, M, 52, 0);
    if ("error" in p) throw new Error(p.error);
    expect(p.sizeLots).toBe(1000);
    const pm = gridMargin(p, T(52), 70);
    expect(pm.longLots).toBe(3000);
    expect(pm.shortLots).toBe(2000);
    expect(pm.requiredSide).toBe("short");
    expect(pm.requiredPriceUsd).toBeCloseTo(91, 9);
    expect(pm.requiredMarginUsd).toBeCloseTo((20 * 91) / 25, 9);
    expect(startCheck(p, T(52), a)).toEqual({ error: expect.stringContaining("needs $72.80 of initial margin at 25x, more than its budget of $70.00: its short side, 20 SOL with every sell filled, valued at $91.00") });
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
    const r = startCheck(g, T(100.3), { equityUsd: 5000, allocatedUsd: 3000 });
    expect(r).toEqual({ ok: true, margin: m });
  });
});

// The plan's grid after ten buys filled down to 90 (49.8 SOL long at an average of 94.5, cash −4706.10), the
// price at 88: 20 sells rest (91…110), no buys.
const down = [99, 98, 97, 96, 95, 94, 93, 92, 91, 90].reduce((s, p, i) => fill(s, p, "buy", `d${i}`), g);

describe("positionMaintenanceUsd: the inventory alone, at the price, at the market's own maintenance", () => {
  it("long: |inventory| at the price × the maintenance fraction, whatever rests", () => {
    expect(gridPnl(down, null).positionLots).toBe(4980);
    expect(gridMargin(down, T(88), 2000).positionMaintenanceUsd).toBeCloseTo(49.8 * 88 * 0.02, 9); // 87.648
  });
  it("short: the same on the absolute inventory", () => {
    const s = fill(fill(g, 101, "sell", "a"), 102, "sell", "b");
    expect(gridMargin(s, T(103), 2000).positionMaintenanceUsd).toBeCloseTo(9.96 * 103 * 0.02, 9);
  });
  it("no inventory: 0, though orders rest", () => {
    expect(m.positionMaintenanceUsd).toBe(0);
    expect(m.initialMarginUsd).toBeGreaterThan(0);
  });
  it("unknown maintenance: NaN", () => {
    expect(gridMargin({ ...down, market: { ...M, maintenanceFraction: undefined } }, T(88), 2000).positionMaintenanceUsd).toBeNaN();
  });
  it("at the grid's own liquidation price with every buy filled, budget left equals it: the alert turns on at the price the page shows", () => {
    const liq = gridMargin(down, T(88), 2000).liqDown!;
    expect(liq).toBeCloseTo(55.45, 2);
    const at = gridMargin(down, liq / 0.01, 2000);
    expect(at.budgetLeftUsd).toBeCloseTo(at.positionMaintenanceUsd, 6);
    // the same for a grid with buys still resting, once they have filled
    const half = [99, 98, 97, 96, 95].reduce((x, p, i) => fill(x, p, "buy", `h${i}`), g);
    const all = [94, 93, 92, 91, 90].reduce((x, p, i) => fill(x, p, "buy", `k${i}`), half);
    const l = gridMargin(half, T(96), 2000).liqDown!;
    const there = gridMargin(all, l / 0.01, 2000);
    expect(there.budgetLeftUsd).toBeCloseTo(there.positionMaintenanceUsd, 6);
  });
});

/** The example's position as Phoenix keeps it after the ten buys: 49.8 SOL, a virtual quote of −$4,706.10 (no fees). */
const DOWN_POS = { lots: 4980, virtualQuoteUsd: -4706.1 };
const FLAT = { lots: 0, virtualQuoteUsd: 0 };

describe("accountMargin", () => {
  it("equity is collateral plus Phoenix's unrealised P&L of the grids' markets; margins are Phoenix's fractions of the summed initial margin", () => {
    // the worked example: collateral 2500, the grid down at 88
    const a = accountMargin([{ g: down, priceTicks: T(88), position: DOWN_POS }], 2500);
    expect(a.collateralUsd).toBe(2500);
    expect(a.equityUsd).toBeCloseTo(2500 - 4706.1 + 49.8 * 88, 9); // 2176.30
    expect(a.allocatedUsd).toBeCloseTo(2000 - 4706.1 + 49.8 * 88, 9); // its budget left, 1676.30
    expect(a.freeUsd).toBeCloseTo(500, 9);
    expect(a.initialMarginUsd).toBeCloseTo(175.296, 9); // worst side: 49.8 long, or −49.8 + 99.6 of sells
    expect(a.cancelMarginUsd).toBeCloseTo(175.296 * 0.75, 9); // 131.472
    expect(a.maintenanceMarginUsd).toBeCloseTo(175.296 * 0.5, 9); // 87.648
    expect([CANCEL_OF_INITIAL, MAINTENANCE_OF_INITIAL]).toEqual([0.75, 0.5]);
    // before the fills: equity 2500, the budget 2000 set aside, 500 free, as after them
    const fresh = accountMargin([{ g, priceTicks: T(100.3), position: FLAT }], 2500);
    expect([fresh.equityUsd, fresh.allocatedUsd, fresh.freeUsd]).toEqual([2500, 2000, 500]);
    const two = accountMargin([{ g: down, priceTicks: T(88), position: DOWN_POS }, { g, priceTicks: T(100.3), position: FLAT }], 5000);
    expect(two.equityUsd).toBeCloseTo(5000 - 323.7, 9);
    expect(two.initialMarginUsd).toBeCloseTo(175.296 + (49.8 * 100.3) / 25, 9);
    expect(two.allocatedUsd).toBeCloseTo(1676.3 + 2000, 9);
    expect(two.freeUsd).toBeCloseTo(1000, 9);
  });

  it("equity is Phoenix's, not the grid's: a position held before the grid counts in it, and is free", () => {
    // 1 SOL held before the grid, bought at 80: Phoenix's virtual quote −80 more
    const a = accountMargin([{ g: { ...down, basePositionLots: 100 }, priceTicks: T(88), position: { lots: 5080, virtualQuoteUsd: -4786.1 } }], 2500);
    expect(a.equityUsd).toBeCloseTo(2176.3 + 8, 9);
    expect(a.allocatedUsd).toBeCloseTo(1676.3, 9);
    expect(a.freeUsd).toBeCloseTo(508, 9);
  });

  it("a grid with no price is valued at its own empty level on both sides; no position, no unrealised P&L; a stopped grid adds nothing; a halted one keeps its inventory's margin and its budget", () => {
    // the empty level after the ten buys is 90
    expect(down.levelTicks[down.e]).toBe(T(90));
    const a = accountMargin([{ g: down, priceTicks: null, position: DOWN_POS }], 2500);
    expect(a.equityUsd).toBeCloseTo(2500 - 4706.1 + 49.8 * 90, 9);
    expect(a.allocatedUsd).toBeCloseTo(2000 - 4706.1 + 49.8 * 90, 9);
    expect(a.freeUsd).toBeCloseTo(500, 9);
    expect(a.initialMarginUsd).toBeCloseTo((49.8 * 90) / 25, 9);
    expect(accountMargin([{ g: down, priceTicks: T(88), position: null }], 2500).equityUsd).toBe(2500);
    expect(accountMargin([{ g: { ...down, status: "stopped" }, priceTicks: T(88), position: FLAT }], 2500)).toMatchObject({ equityUsd: 2500, initialMarginUsd: 0, allocatedUsd: 0, freeUsd: 2500 });
    const h = accountMargin([{ g: { ...down, status: "halted" }, priceTicks: T(88), position: DOWN_POS }], 2500);
    expect(h.allocatedUsd).toBeCloseTo(1676.3, 9);
    expect(h.equityUsd).toBeCloseTo(2176.3, 9);
    expect(h.freeUsd).toBeCloseTo(500, 9);
    expect(h.initialMarginUsd).toBeCloseTo(175.296, 9);
  });

  it("a market whose margin rules are unknown (NaN) adds 0 to the initial margin", () => {
    const a = accountMargin([{ g: { ...down, market: { tickSize: 100, baseLotsDecimals: 2 } }, priceTicks: T(88), position: DOWN_POS }], 2500);
    expect(a.initialMarginUsd).toBe(0);
    expect(a.equityUsd).toBeCloseTo(2176.3, 9);
  });
});

describe("free does not depend on having a price", () => {
  /** Phoenix's bookkeeping of the grid's fills: adds move the virtual quote, reduces realise at average cost. */
  const phoenix = (fills: [number, number][], collateral: number) => {
    let lots = 0;
    let vq = 0;
    let c = collateral;
    for (const [d, p] of fills) {
      const usd = (n: number) => (n / 100) * p;
      let rest = d;
      if (lots !== 0 && Math.sign(rest) !== Math.sign(lots)) {
        const closed = Math.min(Math.abs(rest), Math.abs(lots));
        const share = vq * (closed / Math.abs(lots));
        c += share + Math.sign(lots) * usd(closed);
        vq -= share;
        lots += Math.sign(rest) * closed;
        rest -= Math.sign(rest) * closed;
      }
      if (rest !== 0) {
        vq -= Math.sign(rest) * usd(Math.abs(rest));
        lots += rest;
      }
    }
    return { collateral: c, position: { lots, virtualQuoteUsd: vq } };
  };
  // the reviewer's probe: ten buys 99 → 90, then the sells at 91 and 92 (Phoenix realises at average cost)
  const sold = fill(fill(down, 91, "sell", "s1"), 92, "sell", "s2");
  const ph = phoenix([...[99, 98, 97, 96, 95, 94, 93, 92, 91, 90].map((p): [number, number] => [498, p]), [-498, 91], [-498, 92]], 2500);

  it("is 500.00 with a price, with none, halted, at any common price", () => {
    expect(ph.collateral).toBeCloseTo(2500 + 0.1 * -4706.1 + 4.98 * 91 + (0.9 * -4706.1 * 498) / 4482 + 4.98 * 92, 6);
    expect(ph.position.lots).toBe(3984);
    for (const priceTicks of [T(92), T(80), T(88), null]) {
      for (const status of ["running", "halted"] as const) {
        const a = accountMargin([{ g: { ...sold, status }, priceTicks, position: ph.position }], ph.collateral);
        expect(a.freeUsd).toBeCloseTo(500, 6);
      }
    }
    // with no price the grid's empty level (92 after the sells) stands in on both sides
    expect(sold.levelTicks[sold.e]).toBe(T(92));
    const none = accountMargin([{ g: sold, priceTicks: null, position: ph.position }], ph.collateral);
    expect(none.equityUsd).toBeCloseTo(accountMargin([{ g: sold, priceTicks: T(92), position: ph.position }], ph.collateral).equityUsd, 9);
  });
});

describe("guard", () => {
  const one = (c: number, price: number) => {
    const grids = [{ g: down, priceTicks: T(price), position: DOWN_POS }];
    return guard(accountMargin(grids, c), grids);
  };

  it("a healthy account has no findings (the worked example: collateral 2500, the grid 49.8 SOL long at 88)", () => {
    expect(one(2500, 88)).toEqual([]);
    const fresh = [{ g, priceTicks: T(100.3), position: FLAT }];
    expect(guard(accountMargin(fresh, 2000), fresh)).toEqual([]);
  });

  it("free short by a rounding cent is not reported; a budget a cent above free fits, more does not", () => {
    // equity 1008.12, the other grids' budgets left 436.00004249308535: free 572.1199575…, shown as $572.12
    const others = 436.00004249308535;
    const free = 1008.12 - others;
    expect(fitsFree(free, free)).toBe(true);
    expect(fitsFree(572.12, free)).toBe(true); // the two-decimal figure the page shows
    expect(fitsFree(572.14, free)).toBe(false);
    expect(FUNDS_TOLERANCE_USD).toBe(0.01);
    expect(startCheck(grid({ marginBudgetUsd: free }), T(100.3), { equityUsd: 1008.12, allocatedUsd: others })).toHaveProperty("ok", true);
    expect(startCheck(grid({ marginBudgetUsd: 572.12 }), T(100.3), { equityUsd: 1008.12, allocatedUsd: others })).toHaveProperty("ok", true);
    // the new grid started on exactly that: free is 0 to a hair, and no over-allocated finding
    const fresh = grid({ marginBudgetUsd: free });
    const grids = [{ g: fresh, priceTicks: T(100.3), position: FLAT }];
    const a = accountMargin(grids, 1008.12 - others - 1e-9);
    expect(guard(a, grids)).toEqual([]);
    expect(guard(accountMargin(grids, free - 0.02), grids)).toEqual([{ kind: "over-allocated", shortUsd: expect.closeTo(0.02, 9) }]);
  });

  it("budgets above the equity are reported with the shortfall", () => {
    // collateral 1500: equity 1176.30, 1676.30 set aside
    expect(one(1500, 88)).toEqual([{ kind: "over-allocated", shortUsd: expect.closeTo(500, 9) }]);
  });

  it("equity within a quarter of the cancel margin is reported", () => {
    // at 50: unrealised −4706.10 + 2490 = −2216.10; initial 49.8 × 50 ÷ 25 = 99.60, cancel 74.70, × 1.25 = 93.375
    expect(MARGIN_LOW_FACTOR).toBe(1.25);
    const low = one(2300, 50); // equity 83.90; the grid's budget left −216.10, so 300 is still free: not over-allocated
    expect(low).toContainEqual({ kind: "margin-low", equityUsd: expect.closeTo(83.9, 9), cancelMarginUsd: expect.closeTo(74.7, 9) });
    expect(low.some((f) => f.kind === "over-allocated")).toBe(false);
    expect(one(2310, 50).some((f) => f.kind === "margin-low")).toBe(false); // equity 93.90
    // no initial margin, no cancel margin: never low
    expect(guard(accountMargin([], 0), [])).toEqual([]);
  });

  it("a grid whose budget left is under its position's maintenance is reported, the others are not", () => {
    // at 50: budget left 2000 − 4706.10 + 2490 = −216.10; the position's maintenance 49.8 × 50 × 0.02 = 49.80
    const grids = [{ g, priceTicks: T(100.3), position: FLAT }, { g: down, priceTicks: T(50), position: DOWN_POS }];
    const f = guard(accountMargin(grids, 10_000), grids);
    expect(f).toEqual([{ kind: "grid-over-budget", gridIndex: 1, budgetLeftUsd: expect.closeTo(-216.1, 9), maintenanceUsd: expect.closeTo(49.8, 9) }]);
    // at the budget liquidation price (55.45) budget left meets maintenance: just above it, nothing
    expect(gridMargin(down, T(88), 2000).liqDown).toBeCloseTo(55.45, 2);
    const at = (p: number) => [{ g: down, priceTicks: T(p), position: DOWN_POS }];
    expect(guard(accountMargin(at(55.5), 10_000), at(55.5))).toEqual([]);
    expect(guard(accountMargin(at(55.4), 10_000), at(55.4))).toEqual([{ kind: "grid-over-budget", gridIndex: 0, budgetLeftUsd: expect.any(Number), maintenanceUsd: expect.any(Number) }]);
  });

  it("a grid with no inventory never has used up its budget, whatever its budget left", () => {
    const broke = [{ g: { ...g, feesUsd: 5000 }, priceTicks: T(100.3), position: FLAT }]; // budget left 2000 − 5000 < 0, but nothing held
    expect(gridMargin(broke[0]!.g, T(100.3), 2000).budgetLeftUsd).toBeLessThan(0);
    expect(guard(accountMargin(broke, 10_000), broke).filter((f) => f.kind === "grid-over-budget")).toEqual([]);
  });
});

describe("positions outside the grids", () => {
  // a 10 SOL long on a market with no grid, bought at $100 (virtual quote −1000), now at $80: −$200
  const OUT = { symbol: "SOL", market: M, lots: 1000, virtualQuoteUsd: -1000, priceTicks: T(80) };

  it("the reviewer's probe: collateral $1,000 and a 10 SOL long $200 under water outside any grid → equity $800, its initial margin set aside, a $1,000 budget refused with the numbers", () => {
    const a = accountMargin([], 1000, [OUT]);
    expect(a.equityUsd).toBeCloseTo(800, 9);
    expect(a.outsideMarginUsd).toBeCloseTo((10 * 80) / 25, 9); // 32
    expect(a.allocatedUsd).toBeCloseTo(32, 9);
    expect(a.freeUsd).toBeCloseTo(768, 9);
    expect(a.initialMarginUsd).toBeCloseTo(32, 9);
    expect(a.cancelMarginUsd).toBeCloseTo(24, 9);
    expect(a.maintenanceMarginUsd).toBeCloseTo(16, 9);
    expect(a.outsideUnpriced).toEqual([]);
    const r = startCheck(grid({ marginBudgetUsd: 1000 }), T(100.3), { equityUsd: a.equityUsd, allocatedUsd: a.allocatedUsd, outsideMarginUsd: a.outsideMarginUsd });
    expect(r).toEqual({ error: "the budget $1000.00 is more than the vault has free: the account's equity on Phoenix is about $800.00, $32.00 is set aside for your grids and for the margin of your other open positions, $768.00 is free. Lower the budget or add margin." });
  });

  it("with no outside position, the totals are as before and the outside fields are empty", () => {
    const grids = [{ g: down, priceTicks: T(88), position: DOWN_POS }];
    expect(accountMargin(grids, 2500, [])).toEqual({ ...accountMargin(grids, 2500), outsideMarginUsd: 0, outsideUnpriced: [] });
    expect(accountMargin(grids, 2500)).toMatchObject({ outsideMarginUsd: 0, outsideUnpriced: [] });
  });

  it("an outside position with no price (or no margin rules) is listed as unpriced and adds nothing it cannot know; the guard raises no over-allocated from it", () => {
    const a = accountMargin([], 1000, [{ ...OUT, priceTicks: null }, { ...OUT, symbol: "ETH", market: { tickSize: 100, baseLotsDecimals: 2 } }, { ...OUT, symbol: "asset 9", market: null }]);
    expect(a.outsideUnpriced).toEqual(["SOL", "ETH", "asset 9"]);
    expect([a.equityUsd, a.allocatedUsd, a.outsideMarginUsd, a.initialMarginUsd]).toEqual([1000, 0, 0, 0]);
    // budgets above the equity, but an unpriced position: the shortfall is a number the bot does not know
    const grids = [{ g, priceTicks: T(100.3), position: FLAT }];
    const short = accountMargin(grids, 1500, [{ ...OUT, priceTicks: null }]);
    expect(short.freeUsd).toBeLessThan(0);
    expect(guard(short, grids).some((f) => f.kind === "over-allocated")).toBe(false);
    expect(guard(accountMargin(grids, 1500), grids).some((f) => f.kind === "over-allocated")).toBe(true);
  });

  it("a short outside position: unrealised = virtual quote + lots × price, margin on its size", () => {
    // 5 SOL short sold at $100 (virtual quote +500), now at $90: +$50
    const a = accountMargin([], 1000, [{ ...OUT, lots: -500, virtualQuoteUsd: 500, priceTicks: T(90) }]);
    expect(a.equityUsd).toBeCloseTo(1050, 9);
    expect(a.outsideMarginUsd).toBeCloseTo((5 * 90) / 25, 9); // 18
    expect(a.freeUsd).toBeCloseTo(1032, 9);
  });

  it("conservation: the grids' fills and prices still leave free unchanged; the outside position's own price move changes free by its P&L change minus its margin change", () => {
    const at = (gs: { g: GridState; p: number; pos: { lots: number; virtualQuoteUsd: number } }[], outPrice: number) =>
      accountMargin(gs.map((x) => ({ g: x.g, priceTicks: T(x.p), position: x.pos })), 5000, [{ ...OUT, priceTicks: T(outPrice) }]);
    const base = at([{ g, p: 100.3, pos: FLAT }], 80);
    // the grid fills ten buys and the price moves to 88: free is where it was
    expect(at([{ g: down, p: 88, pos: DOWN_POS }], 80).freeUsd).toBeCloseTo(base.freeUsd, 9);
    // the outside position moves from 80 to 70: P&L −100, its margin 32 → 28 (−4): free −96
    const moved = at([{ g: down, p: 88, pos: DOWN_POS }], 70);
    expect(moved.freeUsd - base.freeUsd).toBeCloseTo(-100 - (28 - 32), 9);
  });
});
