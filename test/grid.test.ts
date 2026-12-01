import { describe, expect, it } from "vitest";
import { type Action, type GridState, type OurOrder, applyFill, buildGrid, expectedPosition, gridPnl, initialActions, missedFills, openingOrder, reconcile, stopTrigger, withFill, withOpening, withPnlFields } from "../src/grid.js";

// 1 tick = $0.01 (tickSize 100, 2 base-lot decimals); 1 base = 100 lots
const M = { tickSize: 100, baseLotsDecimals: 2 };
const CFG = { symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 };
const T = (usd: number) => Math.round(usd * 100);
const NOW = 1_700_000_000_000;

function grid(): GridState {
  const g = buildGrid(CFG, M, 100.3, NOW);
  if ("error" in g) throw new Error(g.error);
  return g;
}
const SIZE = Math.floor((50 / 100.3) * 100); // 49 lots
const places = (a: Action[]) => a.filter((x) => x.kind === "place").map((x) => (x.kind === "place" ? `${x.side}@${x.level}` : ""));
let n = 0;
const fill = (side: "buy" | "sell", priceTicks: number, lots = SIZE, seq = `sig${++n}:0`) => ({ seq, side, priceTicks, lots });
/** The grid's own resting orders as the book would show them. */
const bookOf = (s: GridState, drop: number[] = []): OurOrder[] =>
  Object.entries(s.resting)
    .filter(([k]) => !drop.includes(Number(k)))
    .map(([, r]) => ({ side: r.side, priceTicks: r.priceTicks, remainingLots: r.remainingLots }));

describe("buildGrid", () => {
  it("buildGrid places levels, size and e0", () => {
    const g = grid();
    expect(g.levelTicks).toHaveLength(21);
    expect(g.levelTicks[0]).toBe(T(90));
    expect(g.levelTicks[20]).toBe(T(110));
    expect(g.levelTicks[10]).toBe(T(100));
    expect(g.e0).toBe(10);
    expect(g.e).toBe(10);
    expect(g.sizeLots).toBe(SIZE);
    expect(g.status).toBe("running");
  });

  it("buildGrid rejects a mark outside the range", () => {
    expect(buildGrid(CFG, M, 120, NOW)).toEqual({ error: expect.stringMatching(/outside/) });
    expect(buildGrid(CFG, M, 80, NOW)).toEqual({ error: expect.stringMatching(/outside/) });
  });

  it("buildGrid rejects bad inputs", () => {
    expect(buildGrid({ ...CFG, levels: 1 }, M, 100, NOW)).toHaveProperty("error");
    expect(buildGrid({ ...CFG, levels: 61 }, M, 100, NOW)).toHaveProperty("error");
    expect(buildGrid({ ...CFG, levels: 2.5 }, M, 100, NOW)).toHaveProperty("error");
    expect(buildGrid({ ...CFG, usdPerOrder: 0.001 }, M, 100, NOW)).toHaveProperty("error");
    expect(buildGrid({ ...CFG, lower: 110, upper: 90 }, M, 100, NOW)).toHaveProperty("error");
    // 60 levels over $0.10 = $0.0017 apart: neighbours round to the same $0.01 tick
    expect(buildGrid({ ...CFG, lower: 100, upper: 100.1, levels: 60 }, M, 100.05, NOW)).toEqual({ error: expect.stringMatching(/tick/) });
  });
});

describe("initialActions", () => {
  it("initialActions: buys below e, sells above", () => {
    const a = initialActions(grid());
    expect(a).toHaveLength(20);
    expect(places(a)).toEqual([...Array.from({ length: 10 }, (_, k) => `buy@${k}`), ...Array.from({ length: 10 }, (_, k) => `sell@${k + 11}`)]);
    for (const x of a) if (x.kind === "place") expect(x.lots).toBe(SIZE);
  });
});

describe("applyFill", () => {
  it("full buy fill moves e down and places a sell", () => {
    const r = applyFill(grid(), fill("buy", T(99)));
    expect(r.state.e).toBe(9);
    expect(r.actions).toEqual([{ kind: "place", level: 10, side: "sell", priceTicks: T(100), lots: SIZE }]);
    expect(r.state.resting[10]).toMatchObject({ side: "sell", counter: true });
    expect(r.state.resting[9]).toBeUndefined();
  });

  it("full sell fill moves e up and places a buy", () => {
    const r = applyFill(grid(), fill("sell", T(101)));
    expect(r.state.e).toBe(11);
    expect(places(r.actions)).toEqual(["buy@10"]);
  });

  it("partial fill places nothing", () => {
    const r = applyFill(grid(), fill("buy", T(99), 20));
    expect(r.actions).toEqual([]);
    expect(r.state.e).toBe(10);
    expect(r.state.resting[9]!.remainingLots).toBe(SIZE - 20);
    const done = applyFill(r.state, fill("buy", T(99), SIZE - 20));
    expect(places(done.actions)).toEqual(["sell@10"]);
  });

  it("duplicate seq is ignored", () => {
    const f = fill("buy", T(99));
    const once = applyFill(grid(), f);
    const twice = applyFill(once.state, f);
    expect(twice.actions).toEqual([]);
    expect(twice.state.e).toBe(9);
  });

  it("fill at a slid price counts for the nearest resting level", () => {
    const r = applyFill(grid(), fill("buy", T(99) - 3));
    expect(r.state.e).toBe(9);
    expect(places(r.actions)).toEqual(["sell@10"]);
  });

  it("counter fill counts a round trip", () => {
    const a = applyFill(grid(), fill("buy", T(99)));
    const b = applyFill(a.state, fill("sell", T(100)));
    expect(b.state.roundTrips).toBe(1);
    expect(b.state.spreadUsd).toBeCloseTo(1 * (SIZE / 100), 9);
    expect(b.state.e).toBe(10);
    expect(places(b.actions)).toEqual(["buy@9"]);
  });

  it("does nothing once the grid is not running", () => {
    const g = { ...grid(), status: "halted" as const };
    expect(applyFill(g, fill("buy", T(99))).actions).toEqual([]);
  });
});

describe("reconcile", () => {
  it("reconcile places nothing when book and position agree", () => {
    const g = grid();
    expect(reconcile(g, bookOf(g), 0).actions).toEqual([]);
  });

  it("reconcile recovers missed fills from position", () => {
    const g = grid();
    const r = reconcile(g, bookOf(g, [9, 8]), 2 * SIZE);
    expect(r.state.e).toBe(8);
    expect(places(r.actions).sort()).toEqual(["sell@10", "sell@9"]);
  });

  it("reconcile handles both sides filled in an outage", () => {
    const g = grid();
    const r = reconcile(g, bookOf(g, [9, 11]), 0);
    expect(r.state.e).toBe(10);
    expect(places(r.actions).sort()).toEqual(["buy@9", "sell@11"]);
  });

  it("reconcile re-places a risk-engine cancel", () => {
    const g = grid();
    const r = reconcile(g, bookOf(g, [5]), 0);
    expect(places(r.actions)).toEqual(["buy@5"]);
  });

  it("reconcile accounts for partial fills on the book", () => {
    const g = grid();
    // two buys filled, then the counter sell at 9 got half filled: position 2 - 0.5 = 1.5 orders
    const a = applyFill(applyFill(g, fill("buy", T(99))).state, fill("buy", T(98))).state;
    const book = bookOf(a).map((o) => (o.side === "sell" && o.priceTicks === T(99) ? { ...o, remainingLots: SIZE - 20 } : o));
    const r = reconcile(a, book, 2 * SIZE - 20);
    expect(r.actions).toEqual([]);
    expect(r.state.e).toBe(8);
  });

  it("reconcile halts when position is off the grid", () => {
    const g = grid();
    expect(reconcile(g, bookOf(g), 11 * SIZE).actions).toEqual([{ kind: "halt", reason: expect.any(String) }]);
    const half = reconcile(g, bookOf(g), 2 * SIZE + Math.floor(SIZE / 2));
    expect(half.actions).toEqual([{ kind: "halt", reason: expect.any(String) }]);
    expect(half.state.status).toBe("halted");
    expect(half.state.haltReason).toMatch(/position/);
  });

  it("reconcile halts on an unexpected order", () => {
    const g = grid();
    const r = reconcile(g, [...bookOf(g, [15]), { side: "buy", priceTicks: T(105), remainingLots: SIZE }], 0);
    expect(r.actions[0]).toMatchObject({ kind: "halt", reason: "unexpected buy order at $105 on the book" });
  });

  it("reconcile halts when all our orders vanish with position unchanged", () => {
    const r = reconcile(grid(), [], 0);
    expect(r.actions).toEqual([{ kind: "halt", reason: expect.stringMatching(/none of our orders/) }]);
  });

  it("reconcile assigns slid book orders to the nearest level of their side", () => {
    const g = grid();
    const book = bookOf(g).map((o) => (o.priceTicks === T(97) ? { ...o, priceTicks: T(97) - 3 } : o));
    const r = reconcile(g, book, 0);
    expect(r.actions).toEqual([]);
    expect(r.state.resting[7]!.priceTicks).toBe(T(97) - 3);
  });

  it("reconcile keeps a buy that slid more than half a step below its level", () => {
    const g = applyFill(grid(), fill("buy", T(99))).state; // e = 9, counter sell at 10
    // the buy at level 8 rests 0.6 of a step lower (slid), nearer level 7's price
    const book = bookOf(g).map((o) => (o.priceTicks === T(98) ? { ...o, priceTicks: T(98) - 60 } : o));
    const r = reconcile(g, book, SIZE);
    expect(r.actions).toEqual([]);
    expect(r.state.resting[8]!.priceTicks).toBe(T(98) - 60);
  });

  it("reconcile halts on an empty book even when the position moved", () => {
    const r = reconcile(grid(), [], SIZE);
    expect(r.actions).toEqual([{ kind: "halt", reason: expect.stringMatching(/none of our orders/) }]);
  });

  it("reconcile measures the position from the grid's base", () => {
    const g = { ...grid(), basePositionLots: -500 };
    expect(reconcile(g, bookOf(g), -500).actions).toEqual([]);
    expect(reconcile(g, bookOf(g, [9]), -500 + SIZE).state.e).toBe(9);
  });

  it("reconcile halt kinds name the cause", () => {
    const g = grid();
    expect(reconcile(g, bookOf(g), 11 * SIZE).state.haltKind).toBe("position");
    expect(reconcile(g, [...bookOf(g, [15]), { side: "buy", priceTicks: T(105), remainingLots: SIZE }], 0).state.haltKind).toBe("order");
    expect(reconcile(g, [], 0).state.haltKind).toBe("book");
    expect(g.haltKind).toBeNull();
    expect(g.fills).toEqual([]);
  });
});


describe("missedFills", () => {
  it("missedFills records each buy level the empty level passed, highest first", () => {
    const g = grid();
    const r = reconcile(g, bookOf(g, [9, 8]), 2 * SIZE);
    expect(r.state.e).toBe(8);
    const m = missedFills(g, r.state, NOW);
    expect(m.records).toEqual([
      { t: NOW, side: "buy", priceTicks: T(99), lots: SIZE, counter: { side: "sell", priceTicks: T(100) }, via: "book" },
      { t: NOW, side: "buy", priceTicks: T(98), lots: SIZE, counter: { side: "sell", priceTicks: T(99) }, via: "book" },
    ]);
    expect(m.roundTrips).toBe(0);
  });

  it("missedFills records sells when the empty level moved up", () => {
    const g = grid();
    const r = reconcile(g, bookOf(g, [11]), -SIZE);
    expect(missedFills(g, r.state, NOW).records).toEqual([{ t: NOW, side: "sell", priceTicks: T(101), lots: SIZE, counter: { side: "buy", priceTicks: T(100) }, via: "book" }]);
  });

  it("missedFills counts a filled counter order as a round trip", () => {
    const g = grid();
    const afterBuy = applyFill(g, fill("buy", T(99))).state; // e = 9, sell@10 is a counter order
    const r = reconcile(afterBuy, bookOf(afterBuy, [10]), 0);
    expect(r.state.e).toBe(10);
    const m = missedFills(afterBuy, r.state, NOW);
    expect(m.records).toHaveLength(1);
    expect(m.roundTrips).toBe(1);
    expect(m.spreadUsd).toBeCloseTo(1 * (SIZE / 100));
  });

  it("missedFills is empty when the empty level did not move", () => {
    const g = grid();
    expect(missedFills(g, g, NOW)).toEqual({ records: [], roundTrips: 0, spreadUsd: 0, cashUsd: 0, feesUsd: 0 });
  });
});

describe("expectedPosition", () => {
  it("expectedPosition is the base plus one order per level moved plus partial fills", () => {
    const g = { ...grid(), basePositionLots: 7 };
    expect(expectedPosition(g)).toBe(7);
    const afterBuy = applyFill(g, fill("buy", T(99))).state;
    expect(expectedPosition(afterBuy)).toBe(7 + SIZE);
    const partial = applyFill(afterBuy, fill("sell", T(100), 10)).state;
    expect(expectedPosition(partial)).toBe(7 + SIZE - 10);
  });
});

describe("P&L", () => {
  // maker fee 1 bp, taker 5 bp
  const MF = { ...M, makerFee: 0.0001, takerFee: 0.0005 };
  const feeGrid = () => {
    const g = buildGrid(CFG, MF, 100.3, NOW);
    if ("error" in g) throw new Error(g.error);
    return g;
  };

  it("a new grid has no P&L", () => {
    expect(gridPnl(feeGrid(), T(100))).toEqual({ matchedUsd: 0, feesUsd: 0, fundingUsd: 0, floatingUsd: 0, totalUsd: 0, positionLots: 0 });
  });

  it("a buy fill books its quote and maker fee, and floats against the price", () => {
    const s = applyFill(feeGrid(), fill("buy", T(99))).state;
    expect(s.cashUsd).toBeCloseTo(-0.49 * 99, 9);
    expect(s.feesUsd).toBeCloseTo(0.49 * 99 * 0.0001, 9);
    const at98 = gridPnl(s, T(98));
    expect(at98.positionLots).toBe(SIZE);
    expect(at98.floatingUsd).toBeCloseTo(-0.49, 9); // bought 0.49 at 99, now 98
    expect(at98.totalUsd).toBeCloseTo(-0.49 - s.feesUsd, 9);
  });

  it("a round trip is all matched profit: nothing floats once the grid is flat", () => {
    let s = applyFill(feeGrid(), fill("buy", T(99))).state;
    s = applyFill(s, fill("sell", T(100))).state;
    const p = gridPnl(s, T(123));
    expect(p.positionLots).toBe(0);
    expect(p.matchedUsd).toBeCloseTo(0.49, 9);
    expect(p.floatingUsd).toBeCloseTo(0, 9);
    expect(p.feesUsd).toBeCloseTo(0.49 * (99 + 100) * 0.0001, 9);
    expect(p.totalUsd).toBeCloseTo(0.49 - p.feesUsd, 9);
  });

  it("the parts always add up to the total, funding included", () => {
    let s = applyFill(feeGrid(), fill("sell", T(101))).state;
    s = applyFill(s, fill("sell", T(102))).state;
    s = { ...s, fundingUsd: -0.07 };
    const p = gridPnl(s, T(104));
    expect(p.totalUsd).toBeCloseTo(p.matchedUsd - p.feesUsd + p.fundingUsd + p.floatingUsd, 9);
    expect(p.floatingUsd).toBeCloseTo(0.49 * (101 - 104) + 0.49 * (102 - 104), 9);
  });

  it("a partial fill books only the lots that filled", () => {
    const s = applyFill(feeGrid(), fill("buy", T(99), 10)).state;
    expect(s.cashUsd).toBeCloseTo(-0.1 * 99, 9);
    expect(gridPnl(s, T(99)).positionLots).toBe(10);
  });

  it("fills a book check found are booked at the level's price, minus what the stream already booked", () => {
    const g = feeGrid();
    const partial = applyFill(g, fill("buy", T(99), 10)).state;
    const after = reconcile(partial, bookOf(partial, [9]), SIZE).state;
    const m = missedFills(partial, after, NOW);
    expect(m.records).toHaveLength(1);
    expect(m.records[0]!.lots).toBe(SIZE - 10);
    expect(m.cashUsd).toBeCloseTo(-0.39 * 99, 9);
    expect(m.feesUsd).toBeCloseTo(0.39 * 99 * 0.0001, 9);
  });

  it("a closed grid holds nothing: its total is final", () => {
    let s = applyFill(feeGrid(), fill("buy", T(99))).state;
    s = { ...withFill(s, "sell", T(98), SIZE, { usd: 0.03 }), closed: true };
    const p = gridPnl(s, T(50));
    expect(p.positionLots).toBe(0);
    expect(p.totalUsd).toBeCloseTo(-0.49 - 0.49 * 99 * 0.0001 - 0.03, 9);
  });

  it("a grid saved before P&L was tracked is rebuilt from where it stands", () => {
    let s = applyFill(feeGrid(), fill("buy", T(99))).state;
    s = applyFill(s, fill("sell", T(100))).state;
    s = applyFill(s, fill("buy", T(99))).state;
    s = applyFill(s, fill("buy", T(98))).state;
    const old = { ...s, fills: [] } as Partial<GridState>;
    delete old.cashUsd;
    delete old.feesUsd;
    delete old.fundingUsd;
    delete old.stoppedBy;
    delete old.closed;
    const back = withPnlFields(old as GridState);
    expect(back.cashUsd).toBeCloseTo(s.cashUsd, 9);
    expect(back).toMatchObject({ feesUsd: 0, fundingUsd: 0, stoppedBy: null, closed: false });
  });
});

describe("grid profit", () => {
  it("is the real gap between the two tick prices, not the range divided by the levels", () => {
    // 71.28–72.72 in 10 levels is 0.144 apart, but the levels round to cents: 72.00 and 72.14 are 0.14 apart
    const g = buildGrid({ symbol: "SOL", lower: 71.28, upper: 72.72, levels: 10, usdPerOrder: 200 }, M, 72, NOW);
    if ("error" in g) throw new Error(g.error);
    let s = applyFill(g, fill("sell", g.levelTicks[6]!, g.sizeLots)).state;
    s = applyFill(s, fill("buy", g.levelTicks[5]!, g.sizeLots)).state;
    const gap = (g.levelTicks[6]! - g.levelTicks[5]!) / 100;
    expect(s.roundTrips).toBe(1);
    expect(s.spreadUsd).toBeCloseTo(gap * (g.sizeLots / 100), 9);
    // flat again: every cent of it is matched, nothing floats
    expect(gridPnl(s, T(80)).floatingUsd).toBeCloseTo(0, 9);
  });
});

describe("round trips", () => {
  it("re-entering after a trip opens a new one; it is not a second trip", () => {
    let s = applyFill(grid(), fill("buy", T(99))).state; // opens
    s = applyFill(s, fill("sell", T(100))).state; // closes: trip 1
    expect(s.roundTrips).toBe(1);
    s = applyFill(s, fill("buy", T(99))).state; // opens again
    expect(s.roundTrips).toBe(1);
    // the inventory bought at 99 is worth what it cost: nothing floats at 99
    expect(gridPnl(s, T(99)).floatingUsd).toBeCloseTo(0, 9);
    s = applyFill(s, fill("sell", T(100))).state; // trip 2
    expect(s.roundTrips).toBe(2);
    expect(s.spreadUsd).toBeCloseTo(0.98, 9);
  });

  it("counts the short side the same way", () => {
    let s = applyFill(grid(), fill("sell", T(101))).state;
    expect(s.roundTrips).toBe(0);
    s = applyFill(s, fill("buy", T(100))).state;
    expect(s.roundTrips).toBe(1);
    s = applyFill(s, fill("sell", T(101))).state;
    expect(s.roundTrips).toBe(1);
  });
});

describe("stop prices", () => {
  it("must sit outside the range", () => {
    expect(buildGrid({ ...CFG, stopBelow: 95 }, M, 100.3, NOW)).toHaveProperty("error");
    expect(buildGrid({ ...CFG, stopAbove: 110 }, M, 100.3, NOW)).toHaveProperty("error");
    expect(buildGrid({ ...CFG, stopBelow: 88, stopAbove: 112 }, M, 100.3, NOW)).not.toHaveProperty("error");
  });

  it("trigger at or beyond the stop, and never without one", () => {
    const cfg = { ...CFG, stopBelow: 88, stopAbove: 112 };
    expect(stopTrigger(cfg, 88.01)).toBeNull();
    expect(stopTrigger(cfg, 88)).toBe("stop-below");
    expect(stopTrigger(cfg, 80)).toBe("stop-below");
    expect(stopTrigger(cfg, 112)).toBe("stop-above");
    expect(stopTrigger(CFG, 1)).toBeNull();
    expect(stopTrigger(cfg, 0)).toBeNull();
  });
});

describe("modes", () => {
  const build = (mode: "long" | "short" | "neutral", mark = 100.3) => {
    const g = buildGrid({ ...CFG, mode }, M, mark, NOW);
    if ("error" in g) throw new Error(g.error);
    return g;
  };
  const sides = (s: GridState) => initialActions(s).map((a) => (a.kind === "place" ? `${a.side}@${a.level}` : ""));
  it("long: flat at the top, resting around the mark", () => {
    const g = build("long");
    expect([g.e, g.e0]).toEqual([10, 20]);
    expect(sides(g)).toEqual(sides(build("neutral")));
    expect(openingOrder(g)).toEqual({ side: "buy", lots: 490 });
    expect(expectedPosition(g)).toBe(490);
  });
  it("short: flat at the bottom", () => {
    const g = build("short");
    expect([g.e, g.e0]).toEqual([10, 0]);
    expect(openingOrder(g)).toEqual({ side: "sell", lots: 490 });
    expect(expectedPosition(g)).toBe(-490);
  });
  it("neutral and absent mode: no opening", () => {
    expect(openingOrder(build("neutral"))).toBeNull();
    expect(openingOrder(grid())).toBeNull();
  });
  it("long at the top level opens nothing", () => expect(openingOrder(build("long", 109.9))).toBeNull());
  it("short at the bottom level opens nothing", () => expect(openingOrder(build("short", 90.1))).toBeNull());
  it("long walk up: every sell closes a trip, flat at the top, never short", () => {
    let s = build("long");
    for (let k = 11; k <= 20; k++) s = applyFill(s, fill("sell", T(90 + k))).state;
    expect(s.roundTrips).toBe(10);
    expect(expectedPosition(s)).toBe(0);
    expect(s.e).toBe(20);
    expect(Object.values(s.resting).every((r) => r.side === "buy")).toBe(true);
  });
  it("long walk down adds one order per level", () => {
    let s = build("long");
    for (let k = 9; k >= 5; k--) s = applyFill(s, fill("buy", T(90 + k))).state;
    expect(expectedPosition(s)).toBe(490 + 5 * 49);
    expect(s.roundTrips).toBe(0);
  });
  it("short walk down: every buy closes a trip, flat at the bottom", () => {
    let s = build("short");
    for (let k = 9; k >= 0; k--) s = applyFill(s, fill("buy", T(90 + k))).state;
    expect(s.roundTrips).toBe(10);
    expect(expectedPosition(s)).toBe(0);
  });
  it("reconcile with the opening position does not halt", () => {
    const s = build("long");
    const r = reconcile(s, bookOf(s), 490);
    expect(r.state.status).toBe("running");
    expect(r.state.e).toBe(10);
  });
  it("withOpening books the opening at the price and fee", () => {
    const g = withOpening(build("long"), T(100.3), 0.0005);
    expect(g.cashUsd).toBeCloseTo(-4.9 * 100.3, 6);
    expect(g.feesUsd).toBeCloseTo(4.9 * 100.3 * 0.0005, 6);
    expect(withOpening(build("neutral"), T(100.3), 0.0005)).toEqual(build("neutral"));
  });
});
