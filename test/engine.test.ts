import { describe, expect, it } from "vitest";
import type { PerpMarket } from "../src/phoenix/types.js";
import { Engine, type EngineDeps } from "../src/engine.js";
import { type GridState, type OurOrder, type PlaceAction, buildGrid } from "../src/grid.js";

// 1 tick = $0.01, 100 lots per base; grid 90–110, 20 levels, mark 100.3 → e0 = 10, size 49 lots
const MARKET = { symbol: "SOL", assetId: 1, marketPubkey: "book", tickSize: 100, baseLotsDecimals: 2 } as PerpMarket;
const CFG = { symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 };
const SIZE = 49;
const T = (usd: number) => Math.round(usd * 100);

/** An in-memory exchange: a book of our orders, a position, a slot clock and a saved grid. */
function fakeExchange(opts: { saved?: GridState | null; failPlaces?: number } = {}) {
  let slot = 100;
  let failPlaces = opts.failPlaces ?? 0;
  const x = {
    book: [] as OurOrder[],
    position: 0,
    saved: opts.saved ?? (null as GridState | null),
    placed: [] as PlaceAction[],
    cancels: 0,
    logs: [] as string[],
    bookMinSlots: [] as number[],
    checkRequests: 0,
    alerts: [] as string[],
    missed: [] as [number, number][],
    changes: 0,
    closes: [] as string[],
    positionMinSlots: [] as number[],
    slot: () => slot,
    /** A taker fills our order at `priceTicks` in full; returns the stream fill for it. */
    fill(priceTicks: number, seq: string) {
      const i = x.book.findIndex((o) => o.priceTicks === priceTicks);
      const o = x.book.splice(i, 1)[0]!;
      x.position += o.side === "buy" ? o.remainingLots : -o.remainingLots;
      slot += 1;
      return { seq, side: o.side, priceTicks, lots: o.remainingLots, slot, positionAfterLots: x.position };
    },
  };
  const deps: EngineDeps = {
    now: () => 1_700_000_000_000,
    market: async () => MARKET,
    mark: async () => 100.3,
    place: async (a) => {
      if (failPlaces > 0) {
        failPlaces--;
        return { ok: false, error: "blockhash expired" };
      }
      x.placed.push(a);
      x.book.push({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots });
      slot += 1;
      return { ok: true, signature: `sig${x.placed.length}`, slot };
    },
    resolveTraderId: async () => 7,
    closeMarket: async (sym, side, lots) => {
      x.closes.push(`${sym} ${side} ${lots}`);
      x.position += side === "buy" ? lots : -lots;
      slot += 1;
      return { ok: true, signature: `close${x.closes.length}`, slot };
    },
    takerFill: async () => null,
    requestCheck: () => void x.checkRequests++,
    alert: (kind, msg) => void x.alerts.push(`${kind}: ${msg}`),
    missedFills: (n, since) => void x.missed.push([n, since]),
    changed: () => void x.changes++,
    cancelAll: async () => {
      x.cancels++;
      x.book = [];
      slot += 1;
      return slot;
    },
    readBook: async (_s, _id, minSlot) => (x.bookMinSlots.push(minSlot), { orders: x.book.map((o) => ({ ...o })), midTicks: T(100), slot }),
    readPosition: async (_s, minSlot) => (x.positionMinSlots.push(minSlot), { positionLots: x.position, collateralUsd: 1000, slot }),
    save: (s) => {
      x.saved = s ? (JSON.parse(JSON.stringify(s)) as GridState) : null;
    },
    load: () => x.saved,
    log: (l) => x.logs.push(l.msg),
    sleep: async () => undefined,
  };
  return { x, deps };
}

const placesOf = (p: PlaceAction[]) => p.map((a) => `${a.side}@${a.level}`);

describe("Engine", () => {
  it("start places initial orders and saves", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    expect(await e.start(CFG)).toEqual({ ok: true });
    expect(x.placed).toHaveLength(20);
    expect(x.saved?.traderId).toBe(7);
    expect(x.saved?.status).toBe("running");
    expect(e.state().grid?.e).toBe(10);
  });

  it("start is rejected while a grid runs", async () => {
    const { deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    expect(await e.start(CFG)).toEqual({ error: expect.stringMatching(/running/) });
  });

  it("start reports a bad grid without placing anything", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    expect(await e.start({ ...CFG, levels: 1 })).toHaveProperty("error");
    expect(x.placed).toHaveLength(0);
  });

  it("a stream fill places the counter order", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.placed = [];
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
    expect(x.saved?.e).toBe(9);
  });

  it("stream and book check report the same fill once (stream first)", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.placed = [];
    const f = x.fill(T(99), "s1:0");
    await Promise.all([e.onFill(f), e.check()]);
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
  });

  it("stream and book check report the same fill once (book check first)", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.placed = [];
    const f = x.fill(T(99), "s1:0");
    await Promise.all([e.check(), e.onFill(f)]);
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
    expect(e.state().grid?.resting[8]?.remainingLots).toBe(SIZE);
  });

  it("restart with fills during downtime places only missing orders", async () => {
    const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
    const saved = { ...g, traderId: 7 };
    const { x, deps } = fakeExchange({ saved });
    x.book = Object.values(g.resting).map((r) => ({ side: r.side, priceTicks: r.priceTicks, remainingLots: r.remainingLots }));
    x.fill(T(99), "d1");
    x.fill(T(98), "d2");
    const e = new Engine(deps);
    await e.resume();
    expect(placesOf(x.placed).sort()).toEqual(["sell@10", "sell@9"]);
    expect(e.state().grid?.e).toBe(8);
  });

  it("halt cancels all and keeps the position", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.book.push({ side: "buy", priceTicks: T(105), remainingLots: SIZE });
    const before = x.cancels;
    await e.check();
    expect(x.cancels).toBe(before + 1);
    expect(e.state().grid?.status).toBe("halted");
    expect(e.state().grid?.haltReason).toMatch(/unexpected/);
    x.placed = [];
    await e.onFill({ seq: "late:0", side: "buy", priceTicks: T(99), lots: SIZE, slot: 999 });
    expect(x.placed).toEqual([]);
  });

  it("a halt from one skewed read is confirmed by a second read before stopping", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    // first position read is one fill ahead of the book (reads at different slots), the second agrees
    let reads = 0;
    deps.readPosition = async () => ({ positionLots: reads++ === 0 ? SIZE : 0, collateralUsd: 1000, slot: x.slot() });
    const before = x.cancels;
    await e.check();
    expect(x.cancels).toBe(before);
    expect(e.state().grid?.status).toBe("running");
  });

  it("a failed counter order is placed by the next check", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.placed = [];
    let fail = true;
    const orig = deps.place;
    deps.place = async (a) => (fail ? ((fail = false), { ok: false as const, error: "rpc down" }) : orig(a));
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.placed).toEqual([]);
    await e.check();
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
  });

  it("stop cancels all and marks stopped", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const before = x.cancels;
    await e.stop();
    expect(x.cancels).toBe(before + 1);
    expect(x.book).toEqual([]);
    expect(x.saved?.status).toBe("stopped");
    expect(await e.start(CFG)).toEqual({ ok: true });
  });

  it("start with an existing position keeps it as the grid's base", async () => {
    const { x, deps } = fakeExchange();
    x.position = 3 * SIZE + 7; // left over from an earlier grid
    const e = new Engine(deps);
    await e.start(CFG);
    expect(e.state().grid?.basePositionLots).toBe(3 * SIZE + 7);
    await e.check();
    expect(e.state().grid?.status).toBe("running");
    x.placed = [];
    await e.onFill(x.fill(T(99), "s1:0"));
    await e.check();
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
    expect(e.state().grid?.status).toBe("running");
  });

  it("check reads the book at or after the last confirmed order, and the position at or after the book", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const lastPlaceSlot = x.slot();
    await e.check();
    expect(x.bookMinSlots.at(-1)).toBe(lastPlaceSlot);
    expect(x.positionMinSlots.at(-1)).toBe(x.slot());
  });

  it("start cancels leftover orders before placing", async () => {
    const { x, deps } = fakeExchange();
    x.book.push({ side: "buy", priceTicks: T(50), remainingLots: 1 });
    const e = new Engine(deps);
    await e.start(CFG);
    expect(x.cancels).toBe(1);
    expect(x.book).toHaveLength(20);
  });

  it("stop after a halt cancels the orders the halt could not", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const realCancel = deps.cancelAll;
    deps.cancelAll = async () => {
      throw new Error("rpc down");
    };
    x.book.push({ side: "buy", priceTicks: T(105), remainingLots: SIZE });
    await e.check();
    expect(e.state().grid?.status).toBe("halted");
    expect(x.book.length).toBeGreaterThan(0);
    deps.cancelAll = realCancel;
    await e.stop();
    expect(x.book).toEqual([]);
    expect(e.state().grid?.status).toBe("stopped");
  });

  it("resume of a running grid without a trader id cancels and halts", async () => {
    const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
    const { x, deps } = fakeExchange({ saved: { ...g, traderId: null } });
    const e = new Engine(deps);
    await e.resume();
    expect(x.cancels).toBe(1);
    expect(e.state().grid?.status).toBe("halted");
  });

  it("a failing read during a check is logged, not thrown", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    deps.readBook = async () => {
      throw new Error("node behind");
    };
    await expect(e.check()).resolves.toBeUndefined();
    expect(x.logs.at(-1)).toMatch(/book check failed: node behind/);
    expect(e.state().grid?.status).toBe("running");
  });

  it("a failing save during a fill is logged, not thrown", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    deps.save = () => {
      throw new Error("disk full");
    };
    await expect(e.onFill(x.fill(T(99), "s1:0"))).resolves.toBeUndefined();
    expect(x.logs.join("\n")).toMatch(/disk full/);
  });

  it("a stream fill is recorded with its counter order", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(e.state().grid?.fills.at(-1)).toEqual({ t: 1_700_000_000_000, side: "buy", priceTicks: T(99), lots: SIZE, counter: { side: "sell", priceTicks: T(100) }, sig: "s1" });
    expect(x.saved?.fills.at(-1)?.priceTicks).toBe(T(99));
  });

  it("a fill only the book check saw is recorded, marked as found by the check", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.fill(T(99), "missed:0");
    await e.check();
    expect(e.state().grid?.fills).toEqual([{ t: 1_700_000_000_000, side: "buy", priceTicks: T(99), lots: SIZE, counter: { side: "sell", priceTicks: T(100) }, via: "book", since: 1_700_000_000_000 }]);
    expect(x.saved?.fills).toHaveLength(1);
  });

  it("a round trip only the book check saw is counted", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    x.fill(T(100), "missed:0"); // the counter sell fills while the stream is down
    await e.check();
    expect(e.state().grid?.roundTrips).toBe(1);
    expect(e.state().grid?.fills.at(-1)).toMatchObject({ side: "sell", priceTicks: T(100), via: "book" });
  });

  it("a fill seen by both the stream and the check is recorded once", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const f = x.fill(T(99), "s1:0");
    await Promise.all([e.check(), e.onFill(f)]);
    await e.check();
    expect(e.state().grid?.fills).toHaveLength(1);
  });

  it("a failed place asks for an early book check", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    expect(x.checkRequests).toBe(0);
    deps.place = async () => ({ ok: false, error: "blockhash expired" });
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.checkRequests).toBe(1);
  });

  it("a stream fill updates the position shown, with no read", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const reads = x.positionMinSlots.length;
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(e.state().view.positionLots).toBe(SIZE);
    expect(x.positionMinSlots.length).toBe(reads);
    expect(x.checkRequests).toBe(0);
  });

  it("a stream fill whose position the grid can't explain asks for an early check", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const f = x.fill(T(99), "s1:0");
    await e.onFill({ ...f, positionAfterLots: f.positionAfterLots + 5 });
    expect(x.checkRequests).toBe(1);
  });

  it("the engine reports each change", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const before = x.changes;
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.changes).toBeGreaterThan(before);
  });

  it("a book check that finds missed fills reports how many, and since when it last looked", async () => {
    const { x, deps } = fakeExchange();
    let now = 1_000;
    deps.now = () => now;
    const e = new Engine(deps);
    await e.start(CFG); // the grid's start counts as the last look
    now = 5_000;
    await e.check(); // nothing missed: no report
    expect(x.missed).toEqual([]);
    x.fill(T(99), "a:0");
    x.fill(T(98), "b:0");
    now = 9_000;
    await e.check();
    expect(x.missed).toEqual([[2, 5_000]]);
  });

  it("a close that fails raises an alert", async () => {
    const { x, deps } = fakeExchange();
    deps.closeMarket = async () => ({ ok: false, error: "blockhash expired" });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    await e.stop({ close: true });
    expect(x.alerts).toEqual([expect.stringMatching(/^close-failed: .*blockhash expired/)]);
  });

  it("a close that may still land raises an alert", async () => {
    const { x, deps } = fakeExchange();
    deps.closeMarket = async () => ({ ok: false, error: "could not read the status", mayLand: true });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    await e.stop({ close: true });
    expect(x.alerts).toEqual([expect.stringMatching(/^close-unconfirmed: /)]);
  });

  it("a partial fill is recorded without a counter order", async () => {
    const { deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill({ seq: "p:0", side: "buy", priceTicks: T(99), lots: 10, slot: 999 });
    expect(e.state().grid?.fills.at(-1)).toMatchObject({ lots: 10, counter: null });
  });

  it("fill records keep the last 500", async () => {
    const { deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    for (let i = 0; i < 510; i++) await e.onFill({ seq: `p${i}:0`, side: "buy", priceTicks: T(99), lots: 0, slot: 1000 + i });
    expect(e.state().grid?.fills).toHaveLength(500);
  });

  it("a failed Start halts with kind startup", async () => {
    const { deps } = fakeExchange();
    deps.resolveTraderId = async () => null;
    const e = new Engine(deps);
    await e.start(CFG);
    expect(e.state().grid?.haltKind).toBe("startup");
  });

  it("stop with close closes only the grid's part", async () => {
    const { x, deps } = fakeExchange();
    x.position = 100;
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    const r = await e.stop({ close: true });
    expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
    expect(r.closed).toMatchObject({ side: "sell", lots: SIZE, signature: "close1" });
    expect(x.position).toBe(100);
    expect(e.state().grid?.status).toBe("stopped");
  });

  it("stop with close after a position halt closes the whole position", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.position = 149; // changed outside the grid
    await e.check();
    expect(e.state().grid?.haltKind).toBe("position");
    await e.stop({ close: true });
    expect(x.closes).toEqual(["SOL sell 149"]);
  });

  it("stop with close when the grid is flat sends nothing", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const r = await e.stop({ close: true });
    expect(x.closes).toEqual([]);
    expect(r.closed).toEqual({ nothing: "nothing to close" });
    expect(e.state().grid?.status).toBe("stopped");
  });

  it("grid part opposite to the net position is not closed", async () => {
    const { x, deps } = fakeExchange();
    x.position = 100;
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(101), "s1:0")); // grid sells 49 → net +51
    const r = await e.stop({ close: true });
    expect(x.closes).toEqual([]);
    expect(r.closed).toEqual({ nothing: expect.stringMatching(/offsets/) });
  });

  it("a close that fails still leaves the grid stopped", async () => {
    const { x, deps } = fakeExchange();
    deps.closeMarket = async () => ({ ok: false, error: "not filled" });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    const r = await e.stop({ close: true });
    expect(r.closed).toEqual({ error: "not filled" });
    expect(e.state().grid?.status).toBe("stopped");
    expect(x.position).toBe(SIZE);
  });

  it("stop without close keeps the position", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    const r = await e.stop();
    expect(x.closes).toEqual([]);
    expect(r.closed).toBeUndefined();
  });

  it("close position is refused while a grid runs on that market", async () => {
    const { deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    expect(await e.closePosition("SOL")).toMatchObject({ status: 409 });
  });

  it("close position at zero is a 400", async () => {
    const { deps } = fakeExchange();
    const e = new Engine(deps);
    expect(await e.closePosition("SOL")).toEqual({ status: 400, error: "no position" });
  });

  it("close position flattens the whole position", async () => {
    const { x, deps } = fakeExchange();
    x.position = -30;
    const e = new Engine(deps);
    const before = x.cancels;
    const r = await e.closePosition("SOL");
    expect(x.cancels).toBe(before + 1);
    expect(x.closes).toEqual(["SOL buy 30"]);
    expect(r).toMatchObject({ side: "buy", lots: 30 });
  });

  it("stop with close records the close at its average price", async () => {
    const { x, deps } = fakeExchange();
    const sigs: string[] = [];
    deps.takerFill = async (_sym, sig) => (sigs.push(sig), { side: "sell", lots: SIZE, quoteUsd: 0.49 * 99.5 });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    await e.stop({ close: true });
    expect(sigs).toEqual(["close1"]);
    expect(e.state().grid?.fills.at(-1)).toEqual({ t: 1_700_000_000_000, side: "sell", priceTicks: 9950, lots: SIZE, counter: null, via: "close", sig: "close1" });
    expect(x.saved?.fills.at(-1)?.via).toBe("close");
  });

  it("a close whose fill can't be read still succeeds, without a record", async () => {
    const { x, deps } = fakeExchange();
    deps.takerFill = async () => {
      throw new Error("rpc down");
    };
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    const r = await e.stop({ close: true });
    expect(r.closed).toMatchObject({ side: "sell", lots: SIZE });
    expect(e.state().grid?.fills.at(-1)?.via).toBeUndefined();
  });

  it("closing a position on another market records nothing on the grid", async () => {
    const { x, deps } = fakeExchange();
    deps.takerFill = async () => ({ side: "buy", lots: 30, quoteUsd: 30 });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.stop();
    x.position = -30;
    await e.closePosition("BTC");
    expect(e.state().grid?.fills).toEqual([]);
  });

  it("a close that may still land says so", async () => {
    const { x, deps } = fakeExchange();
    deps.closeMarket = async () => ({ ok: false, error: "could not read the status", mayLand: true });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    const r = await e.stop({ close: true });
    expect(r.closed).toEqual({ error: "could not read the status", mayLand: true });
    expect(x.logs.at(-1)).toMatch(/may still land/);
  });
});

