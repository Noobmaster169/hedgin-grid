import { describe, expect, it } from "vitest";
import type { PerpMarket } from "../src/copied/types.js";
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
    slot: () => slot,
    /** A taker fills our order at `priceTicks` in full; returns the stream fill for it. */
    fill(priceTicks: number, seq: string) {
      const i = x.book.findIndex((o) => o.priceTicks === priceTicks);
      const o = x.book.splice(i, 1)[0]!;
      x.position += o.side === "buy" ? o.remainingLots : -o.remainingLots;
      slot += 1;
      return { seq, side: o.side, priceTicks, lots: o.remainingLots, slot };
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
      return { ok: true, signature: `sig${x.placed.length}` };
    },
    resolveTraderId: async () => 7,
    cancelAll: async () => {
      x.cancels++;
      x.book = [];
    },
    readBook: async () => ({ orders: x.book.map((o) => ({ ...o })), midTicks: T(100) }),
    readPosition: async () => ({ positionLots: x.position, collateralUsd: 1000, slot }),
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
    await e.check();
    expect(x.cancels).toBe(1);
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
    await e.check();
    expect(x.cancels).toBe(0);
    expect(e.state().grid?.status).toBe("running");
  });

  it("a failed counter order is placed by the next check", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.placed = [];
    let fail = true;
    const orig = deps.place;
    deps.place = async (a) => (fail ? ((fail = false), { ok: false, error: "rpc down" }) : orig(a));
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.placed).toEqual([]);
    await e.check();
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
  });

  it("stop cancels all and marks stopped", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.stop();
    expect(x.cancels).toBe(1);
    expect(x.saved?.status).toBe("stopped");
    expect(await e.start(CFG)).toEqual({ ok: true });
  });
});
