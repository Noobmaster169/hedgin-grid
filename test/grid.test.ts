import { describe, expect, it } from "vitest";
import { type Action, type GridState, type OurOrder, applyFill, buildGrid, expectedPosition, initialActions, missedFills, reconcile } from "../src/grid.js";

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
    expect(missedFills(g, g, NOW)).toEqual({ records: [], roundTrips: 0, spreadUsd: 0 });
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
