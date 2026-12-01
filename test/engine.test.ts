import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { type GridState, type PlaceAction, buildGrid, gridPnl, withOpening } from "../src/grid.js";
import { smallestBudgetUsd } from "../src/margin.js";
import { CFG, fakeExchange, MARKET, SIZE, T } from "./fakeExchange.js";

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

  it("start is refused while the grid is halted, and works once Stop cleared it", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.position += 7; // a position change the grid cannot explain: the check halts
    await e.check();
    expect(e.state().grid?.status).toBe("halted");
    const placed = x.placed.length;
    const cancels = x.cancels;
    expect(await e.start(CFG)).toEqual({ error: "clear the halted grid first (Stop cancels its orders and lets you close or keep the position)" });
    expect(x.placed).toHaveLength(placed);
    expect(x.cancels).toBe(cancels);
    await e.stop();
    expect(await e.start(CFG)).toEqual({ ok: true });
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

  it("resume of a grid saved as 'starting' cancels and halts", async () => {
    const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
    const { x, deps } = fakeExchange({ saved: { ...g, status: "starting", traderId: null } });
    const e = new Engine(deps);
    await e.resume();
    expect(x.cancels).toBe(1);
    expect(e.state().grid?.status).toBe("halted");
    expect(e.state().grid?.haltKind).toBe("startup");
    expect(x.saved?.status).toBe("halted");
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
    deps.save = async () => {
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
    expect(e.state().grid?.fills.at(-1)).toEqual({ t: 1_700_000_000_000, side: "buy", priceTicks: T(99), lots: SIZE, counter: { side: "sell", priceTicks: T(100) }, sig: "s1", seq: "s1:0" });
    expect(x.saved?.fills.at(-1)?.priceTicks).toBe(T(99));
  });

  it("a fill only the book check saw is recorded, marked as found by the check", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.fill(T(99), "missed:0");
    await e.check();
    expect(e.state().grid?.fills).toEqual([{ t: 1_700_000_000_000, side: "buy", priceTicks: T(99), lots: SIZE, counter: { side: "sell", priceTicks: T(100) }, via: "book", since: 1_700_000_000_000, seq: "book:1700000000000:9" }]);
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
    expect(e.state().grid?.fills.at(-1)).toEqual({ t: 1_700_000_000_000, side: "sell", priceTicks: 9950, lots: SIZE, counter: null, via: "close", sig: "close1", seq: "close:close1" });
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
  it("start sends its orders four to a transaction", async () => {
    const { x, deps } = fakeExchange();
    await new Engine(deps).start(CFG);
    expect(x.placed).toHaveLength(20);
    expect(x.txs).toEqual(Array.from({ length: 5 }, () => ({ n: 4, fast: false })));
  });

  it("a transaction that fails is retried one order at a time, so the good orders still land", async () => {
    const { x, deps } = fakeExchange({ failPlaces: 1 });
    await new Engine(deps).start(CFG);
    expect(x.placed).toHaveLength(20);
    // 5 transactions of 4, one of which failed and was sent again as 4 singles
    expect(x.txs.filter((t) => t.n === 4)).toHaveLength(5);
    expect(x.txs.filter((t) => t.n === 1)).toHaveLength(4);
  });

  it("a counter order is sent on the fast path, alone", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.txs = [];
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.txs).toEqual([{ n: 1, fast: true }]);
  });

  it("a counter order still confirming does not hold up the next fill", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const place = deps.place;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let sent = 0;
    deps.place = async (a, o) => {
      sent++;
      await gate;
      return place(a, o);
    };
    const f1 = x.fill(T(99), "s1:0");
    const f2 = x.fill(T(98), "s2:0");
    await e.onFill(f1);
    await e.onFill(f2);
    // both counter orders went out although neither has confirmed
    expect(sent).toBe(2);
    expect(e.state().grid?.e).toBe(8);
    release();
    await e.check();
    expect(e.state().grid?.status).toBe("running");
  });

  it("a book check waits for a counter order on its way instead of placing it again", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const place = deps.place;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    deps.place = async (a, o) => (await gate, place(a, o));
    await e.onFill(x.fill(T(99), "s1:0"));
    x.placed = [];
    const checked = e.check();
    await new Promise((r) => setTimeout(r, 5));
    expect(x.bookMinSlots).toHaveLength(0); // the check has not read the book: it is waiting for the send
    release();
    await checked;
    expect(x.bookMinSlots).toHaveLength(1);
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
    expect(e.state().grid?.status).toBe("running");
  });

  it("start is refused when the collateral can't carry the grid's budget, before anything is cancelled or placed", async () => {
    const { x, deps } = fakeExchange();
    deps.market = async () => ({ ...MARKET, maxLeverage: 20, maintenanceFraction: 0.025 });
    deps.readPosition = async () => ({ positionLots: 0, collateralUsd: 5, slot: x.slot() });
    const r = await new Engine(deps).start(CFG);
    // no equity from the manager: the collateral it read stands in
    expect(r).toEqual({ error: expect.stringContaining("the account's equity on Phoenix is about $5.00, $0.00 is set aside for your grids, $5.00 is free") });
    expect(x.placed).toHaveLength(0);
    expect(x.cancels).toBe(0);
    expect(x.saved).toBeNull();
  });

  it("start checks the budget against the equity the manager gives, and the collateral when it gives none", async () => {
    const { deps } = fakeExchange(); // $1,000 of collateral
    deps.allocated = () => 300;
    deps.equity = () => 1200; // a long in profit: $900 free
    expect(await new Engine(deps).start({ ...CFG, marginBudgetUsd: 950 })).toEqual({ error: expect.stringContaining("the account's equity on Phoenix is about $1200.00, $300.00 is set aside for your grids, $900.00 is free") });
    const { deps: d2 } = fakeExchange();
    d2.allocated = () => 300;
    d2.equity = () => null; // not read yet: the $1,000 read at Start, $700 free
    expect(await new Engine(d2).start({ ...CFG, marginBudgetUsd: 800 })).toEqual({ error: expect.stringContaining("about $1000.00, $300.00 is set aside for your grids, $700.00 is free") });
    const { deps: d3 } = fakeExchange();
    d3.allocated = () => 300;
    d3.equity = () => 1200;
    expect(await new Engine(d3).start({ ...CFG, marginBudgetUsd: 850 })).toEqual({ ok: true });
  });

  it("start counts what the running grids already claim, and refuses a grid with no budget", async () => {
    const { x, deps } = fakeExchange();
    deps.allocated = () => 500; // $1,000 on Phoenix, $500 claimed: a $1,000 budget does not fit
    expect(await new Engine(deps).start(CFG)).toEqual({ error: expect.stringContaining("$500.00 is set aside for your grids, $500.00 is free") });
    expect(await new Engine(deps).start({ ...CFG, marginBudgetUsd: 400 })).toEqual({ ok: true });
    const { x: y, deps: d2 } = fakeExchange();
    const { marginBudgetUsd: _, ...noBudget } = CFG;
    expect(await new Engine(d2).start(noBudget)).toEqual({ error: expect.stringMatching(/no margin budget/) });
    expect(y.placed).toHaveLength(0);
    expect(x.placed.length).toBeGreaterThan(0);
  });

  it("start is refused when a liquidation price would fall inside the range, from the market's own rules", async () => {
    const { x, deps } = fakeExchange();
    // 10 buys of 0.49 SOL at 90…99 cost $463.05; a $25 budget is liquidated near (463.05 − 25) ÷ (4.9 × 0.98) = 91.22
    const r = await new Engine(deps).start({ ...CFG, marginBudgetUsd: 25 });
    expect(r).toEqual({ error: expect.stringMatching(/liquidated near \$91\.22, inside its own range/) });
    expect(x.placed).toHaveLength(0);
  });

  it("a trade at the stop price stops the grid, closes its position and raises an alert", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    await e.onFill(x.fill(T(99), "s1:0"));
    e.onPrice("SOL", T(89));
    await e.check();
    expect(e.state().grid?.status).toBe("running");
    e.onPrice("SOL", T(88));
    e.onPrice("SOL", T(87.5)); // a second trade beyond the stop must not stop it twice
    await e.check();
    const g = e.state().grid!;
    expect(g.status).toBe("stopped");
    expect(g.stoppedBy).toBe("stop-below");
    expect(x.book).toHaveLength(0);
    expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
    expect(x.position).toBe(0);
    expect(x.alerts).toHaveLength(1);
    expect(x.alerts[0]).toMatch(/^stop-triggered: Stop price reached: SOL traded at 88\. .*Closed 0\.49 at market/);
  });

  it("a stop price on another market's trades, or with no stop set, does nothing", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    e.onPrice("BTC", T(1));
    await e.check();
    expect(e.state().grid?.status).toBe("running");
    expect(x.alerts).toHaveLength(0);
  });

  it("the book's mid reaches a stop price the stream never showed", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start({ ...CFG, stopAbove: 112 });
    const read = deps.readBook;
    deps.readBook = async (s, id, min) => ({ ...(await read(s, id, min)), midTicks: T(113) });
    await e.check();
    await e.check();
    expect(e.state().grid?.stoppedBy).toBe("stop-above");
    expect(x.cancels).toBeGreaterThan(1);
  });

  it("an operator's stop is marked as theirs", async () => {
    const { deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.stop();
    expect(e.state().grid?.stoppedBy).toBe("user");
  });

  it("the state carries the grid's P&L, marked at the last trade", async () => {
    const { x, deps } = fakeExchange();
    deps.market = async () => ({ ...MARKET, makerFee: 0.0001, takerFee: 0.0005 });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    e.onPrice("SOL", T(98));
    const p = e.state().pnl!;
    expect(p.positionLots).toBe(SIZE);
    expect(p.floatingUsd).toBeCloseTo(-0.49, 9);
    expect(p.feesUsd).toBeCloseTo(0.49 * 99 * 0.0001, 9);
    await e.onFill(x.fill(T(100), "s2:0"));
    const q = e.state().pnl!;
    expect(q.matchedUsd).toBeCloseTo(0.49, 9);
    expect(q.floatingUsd).toBeCloseTo(0, 9);
    expect(q.totalUsd).toBeCloseTo(0.49 - 0.49 * 199 * 0.0001, 9);
  });

  it("a close books its proceeds and fee: the stopped grid's total is final", async () => {
    const { x, deps } = fakeExchange();
    deps.takerFill = async () => ({ side: "sell", lots: SIZE, quoteUsd: 0.49 * 98, feeUsd: 0.02 });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    await e.stop({ close: true });
    e.onPrice("SOL", T(50));
    const p = e.state().pnl!;
    expect(e.state().grid?.closed).toBe(true);
    expect(p.positionLots).toBe(0);
    expect(p.totalUsd).toBeCloseTo(-0.49 - 0.02, 9);
  });

  it("a book check refreshes the market's funding since the grid started", async () => {
    const { x, deps } = fakeExchange();
    const asked: [string, number][] = [];
    deps.funding = async (s, since) => (asked.push([s, since]), -0.12);
    const e = new Engine(deps);
    await e.start(CFG);
    await e.check();
    await new Promise((r) => setTimeout(r, 0));
    expect(asked[0]).toEqual(["SOL", 1_700_000_000_000]);
    expect(e.state().grid?.fundingUsd).toBe(-0.12);
    expect(x.saved?.fundingUsd).toBe(-0.12);
    expect(e.state().pnl?.totalUsd).toBeCloseTo(-0.12, 9);
  });

  it("an unreadable funding history leaves the last figure", async () => {
    const { deps } = fakeExchange();
    deps.funding = async () => null;
    const e = new Engine(deps);
    await e.start(CFG);
    await e.check();
    await new Promise((r) => setTimeout(r, 0));
    expect(e.state().grid?.fundingUsd).toBe(0);
  });
  it("a fill that lands as the grid stops is booked from the position, so the close and the P&L agree", async () => {
    const { x, deps } = fakeExchange();
    deps.market = async () => ({ ...MARKET, makerFee: 0, takerFee: 0 });
    deps.takerFill = async () => ({ side: "sell", lots: 2 * SIZE, quoteUsd: 2 * 0.49 * 97, feeUsd: 0 });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    x.fill(T(98), "never-streamed"); // the chain filled it; the engine was never told
    await e.stop({ close: true });
    const st = e.state();
    expect(x.closes).toEqual([`SOL sell ${2 * SIZE}`]);
    expect(st.grid?.e).toBe(8);
    expect(st.grid?.fills.map((f) => f.via ?? "stream")).toEqual(["stream", "book", "close"]);
    // bought 0.49 at 99 and at 98, sold 0.98 at 97
    expect(st.pnl?.totalUsd).toBeCloseTo(-0.49 * 2 - 0.49, 9);
    expect(st.view.positionLots).toBe(0);
  });
  it("a transaction that may have landed is not sent again: the book check decides", async () => {
    const { x, deps } = fakeExchange({ failPlaces: 1, mayHaveLanded: true });
    await new Engine(deps).start(CFG);
    expect(x.txs.filter((t) => t.n === 1)).toHaveLength(0);
    expect(x.placed).toHaveLength(16);
    expect(x.checkRequests).toBe(1);
  });

  it("a trader id read that throws halts the start instead of leaving a grid running without one", async () => {
    const { x, deps } = fakeExchange();
    deps.resolveTraderId = async () => {
      throw new Error("429");
    };
    const e = new Engine(deps);
    expect(await e.start(CFG)).toHaveProperty("error");
    expect(e.state().grid?.status).toBe("halted");
    expect(x.book).toHaveLength(0);
  });

  it("a partial fill only a book check saw is booked", async () => {
    const { x, deps } = fakeExchange();
    deps.market = async () => ({ ...MARKET, makerFee: 0 });
    const e = new Engine(deps);
    await e.start(CFG);
    const o = x.book.find((b) => b.priceTicks === T(99))!;
    o.remainingLots -= 20;
    x.position += 20;
    await e.check();
    expect(e.state().grid?.cashUsd).toBeCloseTo(-0.2 * 99, 9);
    await e.onFill({ seq: "rest:0", side: "buy", priceTicks: T(99), lots: SIZE - 20, slot: x.slot() + 1, positionAfterLots: SIZE });
    expect(e.state().grid?.cashUsd).toBeCloseTo(-0.49 * 99, 9);
  });

  it("a book read older than the last fill is never asked for", async () => {
    const { x, deps } = fakeExchange({ failPlaces: 0 });
    const e = new Engine(deps);
    await e.start(CFG);
    const place = deps.place;
    deps.place = async () => ({ ok: false, error: "x", landed: "no" });
    const f = x.fill(T(99), "s1:0");
    await e.onFill(f);
    deps.place = place;
    await e.check();
    expect(x.bookMinSlots.at(-1)).toBeGreaterThanOrEqual(f.slot);
  });

  it("an outside position change at stop is not booked as fills", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    x.position = 0; // flattened by hand; the grid's orders still rest
    await e.stop();
    expect(e.state().grid?.roundTrips).toBe(0);
    expect(e.state().grid?.e).toBe(9);
  });

  it("a close that fails after a stop price is tried again", async () => {
    const { x, deps } = fakeExchange();
    const close = deps.closeMarket;
    let fails = 2;
    deps.closeMarket = async (s, side, lots) => (fails-- > 0 ? { ok: false, error: "would not fill" } : close(s, side, lots));
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    await e.onFill(x.fill(T(99), "s1:0"));
    e.onPrice("SOL", T(87));
    await e.check();
    expect(x.position).toBe(0);
    expect(x.alerts.at(-1)).toMatch(/Closed 0\.49 at market/);
  });

  it("a fill is saved before its counter order is sent", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.order.slice(-2)).toEqual(["save", "place"]);
    expect(x.saved?.e).toBe(9);
  });

  it("a save that fails applies nothing and sends nothing; the next check recovers the fill", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.txs = [];
    x.placed = [];
    const save = deps.save;
    let fail = true;
    deps.save = async (s, sync) => {
      if (fail) {
        fail = false;
        throw new Error("database down");
      }
      return save(s, sync);
    };
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(x.txs).toHaveLength(0);
    expect(e.state().grid?.e).toBe(10);
    expect(x.checkRequests).toBe(1);
    expect(x.logs.join("\n")).toMatch(/database down/);
    await e.check();
    expect(e.state().grid?.e).toBe(9);
    expect(placesOf(x.placed)).toEqual(["sell@10"]);
  });

  it("a grid is 'starting' until its trader id is known, then 'running'", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    expect(x.statuses[0]).toBe("starting");
    expect(x.statuses.at(-1)).toBe("running");
    // the first save is committed before the first order goes out
    expect(x.order[0]).toBe("save");
    expect(x.order.filter((o) => o === "save")).toHaveLength(2);
  });

  it("a fill that arrives while Start runs waits for the grid to be running", async () => {
    const { x, deps } = fakeExchange();
    const resolve = deps.resolveTraderId;
    let fill: Promise<void> | null = null;
    const e = new Engine(deps);
    deps.resolveTraderId = async (s, sig) => {
      fill = e.onFill(x.fill(T(99), "s1:0"));
      return resolve(s, sig);
    };
    await e.start(CFG);
    await fill;
    expect(e.state().grid?.e).toBe(9);
    expect(x.statuses.slice(0, 3)).toEqual(["starting", "running", "running"]);
  });

  it("a Start whose first save fails places nothing", async () => {
    const { x, deps } = fakeExchange();
    deps.save = async () => {
      throw new Error("database down");
    };
    const e = new Engine(deps);
    expect(await e.start(CFG)).toEqual({ error: expect.stringMatching(/database down/) });
    expect(x.txs).toHaveLength(0);
    expect(e.state().grid).toBeNull();
  });

  it("the sync marks survive a restart: a stream fill at or before the saved checked slot is dropped", async () => {
    const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
    const { x, deps } = fakeExchange({ saved: { ...g, traderId: 7 }, sync: { checkedSlot: 500, txSlot: 450, fillSlot: 470, lastLookAt: 123 } });
    x.book = Object.values(g.resting).map((r) => ({ side: r.side, priceTicks: r.priceTicks, remainingLots: r.remainingLots }));
    x.fill(T(99), "downtime:0"); // filled while the process was down: the first check finds it
    const e = new Engine(deps);
    await e.resume();
    expect(x.bookMinSlots[0]).toBe(470); // fillSlot, above txSlot
    expect(x.missed).toEqual([[1, 123]]); // since the saved last look
    expect(e.state().sync).toMatchObject({ checkedSlot: 500, txSlot: 450, fillSlot: 470 });
    x.placed = [];
    await e.onFill({ ...x.fill(T(98), "s1:0"), slot: 480 });
    expect(x.placed).toEqual([]);
    expect(e.state().grid?.e).toBe(9);
    expect(x.sync.checkedSlot).toBe(500);
  });

  it("every fill record carries a seq, unique within the grid", async () => {
    const { x, deps } = fakeExchange();
    deps.takerFill = async () => ({ side: "sell", lots: 2 * SIZE, quoteUsd: 2 * 0.49 * 97, feeUsd: 0 });
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    x.fill(T(98), "never-streamed:0");
    x.fill(T(97), "never-streamed:1");
    const o = x.book.find((b) => b.priceTicks === T(96))!;
    o.remainingLots -= 20;
    x.position += 20;
    await e.check();
    await e.stop({ close: true });
    const seqs = e.state().grid!.fills.map((f) => f.seq);
    expect(seqs).toEqual(["s1:0", "book:1700000000000:p6", "book:1700000000000:8", "book:1700000000000:7", "close:close1"]);
    expect(x.saved?.fills.map((f) => f.seq)).toEqual(seqs);
  });

  it("a loaded grid's records without a seq get one, once", async () => {
    const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
    const fills = [
      { t: 5, side: "buy" as const, priceTicks: T(99), lots: SIZE, counter: null, sig: "abc" },
      { t: 6, side: "sell" as const, priceTicks: T(100), lots: SIZE, counter: null, via: "book" as const },
      { t: 7, side: "sell" as const, priceTicks: T(100), lots: SIZE, counter: null, seq: "kept:0" },
    ];
    const { deps } = fakeExchange({ saved: { ...g, status: "stopped", traderId: 7, fills } });
    const e = new Engine(deps);
    await e.resume();
    expect(e.state().grid?.fills.map((f) => f.seq)).toEqual(["stream:5:0", "book:6:1", "kept:0"]);
  });

  it("two saves requested back to back reach the store one after the other, the second with the newer state", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    let releaseFunding!: () => void;
    const fundingGate = new Promise<void>((r) => (releaseFunding = r));
    deps.funding = async () => (await fundingGate, -0.5);
    await e.check(); // asks for the funding, which answers later
    const save = deps.save;
    let inFlight = 0;
    let overlapped = false;
    const seen: number[] = [];
    let release!: () => void;
    const saveGate = new Promise<void>((r) => (release = r));
    deps.save = async (s, sync) => {
      if (++inFlight > 1) overlapped = true;
      seen.push(s.fundingUsd);
      if (seen.length === 1) await saveGate;
      await save(s, sync);
      inFlight--;
    };
    const checked = e.check(); // its save is held
    await new Promise((r) => setTimeout(r, 5));
    releaseFunding(); // the funding answers while that save is in flight
    await new Promise((r) => setTimeout(r, 5));
    release();
    await checked;
    await new Promise((r) => setTimeout(r, 5));
    expect(overlapped).toBe(false);
    expect(seen).toEqual([0, -0.5]);
    expect(x.saved?.fundingUsd).toBe(-0.5);
  });

  it("a stop whose save fails sends no close and can be pressed again", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    await e.onFill(x.fill(T(99), "s1:0"));
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    await expect(e.stop({ close: true })).rejects.toThrow(/database down/);
    expect(x.closes).toEqual([]);
    expect(e.state().grid?.status).toBe("running");
    deps.save = save;
    const r = await e.stop({ close: true });
    expect(r.closed).toMatchObject({ side: "sell", lots: SIZE });
    expect(x.saved?.status).toBe("stopped");
  });

  it("a stop price during a store outage is tried at most once every 30 s, and completes once the store is back", async () => {
    const { x, deps } = fakeExchange();
    let now = 1_000_000;
    deps.now = () => now;
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    await e.onFill(x.fill(T(99), "s1:0"));
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    const cancels = x.cancels;
    for (let i = 0; i < 10; i++) {
      e.onPrice("SOL", T(87));
      await e.check(); // lets the queued stop run
      now += 1_000;
    }
    expect(x.cancels).toBe(cancels + 1);
    expect(x.alerts).toHaveLength(1);
    expect(x.closes).toEqual([]);
    expect(e.state().grid?.status).toBe("running");
    now += 30_000;
    deps.save = save;
    e.onPrice("SOL", T(87));
    await e.check();
    expect(e.state().grid?.status).toBe("stopped");
    expect(x.saved?.status).toBe("stopped");
    expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
    expect(x.position).toBe(0);
  });

  it("resume of a 'starting' grid cancels its orders even when the save fails", async () => {
    const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
    const { x, deps } = fakeExchange({ saved: { ...g, status: "starting", traderId: null } });
    x.book = Object.values(g.resting).map((r) => ({ side: r.side, priceTicks: r.priceTicks, remainingLots: r.remainingLots }));
    deps.save = async () => {
      throw new Error("database down");
    };
    const e = new Engine(deps);
    await e.resume();
    expect(x.cancels).toBe(1);
    expect(x.book).toEqual([]);
    expect(e.state().grid?.status).toBe("halted");
    expect(x.logs.join("\n")).toMatch(/database down/);
  });

  it("a check whose save fails raises no missed-fills alert: the next check reports them once", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.fill(T(99), "missed:0");
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    await e.check();
    expect(x.missed).toEqual([]);
    expect(x.logs.filter((l) => /stream missed/.test(l))).toHaveLength(0);
    deps.save = save;
    await e.check();
    expect(x.missed).toHaveLength(1);
    expect(x.logs.filter((l) => /stream missed/.test(l))).toHaveLength(1);
  });

  it("while a failed stop-price attempt waits to be tried again, a book check reads nothing and changes nothing", async () => {
    const { x, deps } = fakeExchange();
    let now = 1_000_000;
    deps.now = () => now;
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    await e.onFill(x.fill(T(99), "s1:0"));
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    e.onPrice("SOL", T(87));
    await e.check(); // lets the queued stop run; it cancels the orders and fails to store the stop
    expect(x.book).toEqual([]);
    expect(e.state().grid?.status).toBe("running");
    deps.save = save;
    const reads = x.bookMinSlots.length;
    const positionReads = x.positionMinSlots.length;
    const placed = x.placed.length;
    for (let i = 0; i < 29; i++) {
      now += 1_000;
      await e.check();
    }
    expect(x.bookMinSlots).toHaveLength(reads);
    expect(x.positionMinSlots).toHaveLength(positionReads);
    expect(x.placed).toHaveLength(placed);
    expect(e.state().grid?.status).toBe("running");
    // the stream is down: no further trade. Once the wait is over, a check alone makes the owed stop
    now += 1_000;
    await e.check();
    expect(e.state().grid?.status).toBe("stopped");
    expect(e.state().grid?.stoppedBy).toBe("stop-below");
    expect(x.saved?.status).toBe("stopped");
    expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
    expect(x.position).toBe(0);
    expect(x.placed).toHaveLength(placed);
    expect(x.alerts.at(-1)).toMatch(/stop-triggered: Stop price reached: SOL\. The grid was stopped/);
  });

  it("a user's Stop settles a stop that is owed", async () => {
    const { x, deps } = fakeExchange();
    let now = 1_000_000;
    deps.now = () => now;
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    e.onPrice("SOL", T(87));
    await e.check();
    deps.save = save;
    await e.stop();
    expect(e.state().grid?.status).toBe("stopped");
    expect(e.state().grid?.stoppedBy).toBe("user");
    // a new grid runs normally: its checks read the book
    expect(await e.start(CFG)).toEqual({ ok: true });
    const reads = x.bookMinSlots.length;
    now += 60_000;
    await e.check();
    expect(x.bookMinSlots.length).toBeGreaterThan(reads);
    expect(x.closes).toEqual([]);
  });

  it("a report that throws after a committed save is logged and does not undo the save", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.fill(T(99), "missed:0");
    deps.missedFills = () => {
      throw new Error("alert broke");
    };
    await e.check();
    expect(e.state().grid?.e).toBe(9);
    expect(x.saved?.e).toBe(9);
    expect(x.logs.join("\n")).toMatch(/alert broke/);
    expect(x.logs.filter((l) => /stream missed/.test(l))).toHaveLength(0);
  });

  it("the reports of a stop whose save failed are delivered by the next successful save, past another failed one", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    x.fill(T(99), "missed:0");
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    await expect(e.stop()).rejects.toThrow("database down");
    await e.check(); // its save fails too
    expect(x.missed).toEqual([]);
    deps.save = save;
    await e.stop();
    expect(x.saved?.status).toBe("stopped");
    expect(x.missed).toHaveLength(1);
    expect(x.logs.filter((l) => /stream missed/.test(l))).toHaveLength(1);
  });

  describe("a halted grid's stop prices still apply", () => {
    /** A grid with stop prices, one buy filled (0.49 SOL long), then halted the way `how` makes it. */
    const halted = async (how: "book" | "position" | "order", over: { stopBelow?: number; stopAbove?: number } = { stopBelow: 88, stopAbove: 112 }, base = 0) => {
      const f = fakeExchange();
      let now = 1_000_000;
      f.deps.now = () => now;
      f.x.position = base;
      const e = new Engine(f.deps);
      await e.start({ ...CFG, ...over });
      await e.onFill(f.x.fill(T(99), "s1:0"));
      if (how === "book") f.x.book = [];
      if (how === "position") f.x.position += 7;
      if (how === "order") f.x.book.push({ side: "buy", priceTicks: T(105), remainingLots: SIZE });
      await e.check();
      expect(e.state().grid?.status).toBe("halted");
      expect(e.state().grid?.haltKind).toBe(how);
      f.x.alerts = [];
      return { ...f, e, tick: (ms: number) => void (now += ms) };
    };

    it("a halted (book) grid holding inventory: a trade beyond the lower stop closes the grid's part, stops it and raises one alert; its orders are not cancelled again", async () => {
      const { x, e } = await halted("book");
      const cancels = x.cancels;
      e.onPrice("SOL", T(87.5));
      e.onPrice("SOL", T(87)); // a second trade beyond the stop does not close twice
      await e.idle();
      const g = e.state().grid!;
      expect(g.status).toBe("stopped");
      expect(g.stoppedBy).toBe("stop-below");
      expect(x.saved?.status).toBe("stopped");
      expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
      expect(x.position).toBe(0);
      expect(x.cancels).toBe(cancels);
      expect(x.alerts).toEqual([`stop-triggered: Stop price reached: SOL traded at 87.5. The halted grid's position was closed: 0.49 SOL at market.`]);
    });

    it("with a position held before the grid, only the grid's part is closed", async () => {
      const { x, e } = await halted("book", { stopBelow: 88 }, 300);
      e.onPrice("SOL", T(87));
      await e.idle();
      expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
      expect(x.position).toBe(300);
      expect(e.state().grid?.stoppedBy).toBe("stop-below");
    });

    it("an order halt: the upper stop closes it the same way", async () => {
      const { x, e } = await halted("order");
      e.onPrice("SOL", T(112));
      await e.idle();
      expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
      expect(e.state().grid).toMatchObject({ status: "stopped", stoppedBy: "stop-above" });
    });

    it("a halt whose own cancel failed: the stop cancels first, then closes", async () => {
      const f = await halted("book");
      // the halt's cancel had failed (it says so in its reason)
      (f.e as unknown as { grid: GridState }).grid = { ...f.e.state().grid!, haltReason: `${f.e.state().grid!.haltReason} (its orders could NOT be cancelled: press Stop to cancel them)` };
      f.x.book.push({ side: "sell", priceTicks: T(101), remainingLots: SIZE });
      const cancels = f.x.cancels;
      f.e.onPrice("SOL", T(87));
      await f.e.idle();
      expect(f.x.cancels).toBe(cancels + 1);
      expect(f.x.book).toEqual([]);
      expect(f.x.closes).toEqual([`SOL sell ${SIZE}`]);
      expect(f.e.state().grid?.status).toBe("stopped");
    });

    it("a position halt: nothing is sent, one alert per stop side, never again for that side", async () => {
      const { x, e } = await halted("position");
      const cancels = x.cancels;
      e.onPrice("SOL", T(87));
      await e.idle();
      e.onPrice("SOL", T(86));
      await e.idle();
      expect(x.closes).toEqual([]);
      expect(x.cancels).toBe(cancels);
      expect(e.state().grid?.status).toBe("halted");
      expect(x.alerts).toEqual(["stop-triggered: Stop price reached on SOL at 87, but this grid halted because its position changed outside it, so the bot will not close it for you. Close it from the Position view if you want out."]);
      e.onPrice("SOL", T(113));
      await e.idle();
      expect(x.alerts).toHaveLength(2);
      expect(x.alerts[1]).toMatch(/^stop-triggered: Stop price reached on SOL at 113, but this grid halted/);
    });

    describe("a position that is not what it was when the grid halted", () => {
      const NEUTRAL = /^stop-triggered: Stop price reached on SOL at 87, but your SOL position \(.+ SOL\) is not what it was when the grid halted \(.+ SOL\), so the grid's part of it is not known: the bot closed nothing\. Close it from the Position view if you want out\.$/;

      it("the halt stores the position its check read", async () => {
        const { e, x } = await halted("book");
        expect(e.state().grid?.haltPositionLots).toBe(SIZE);
        expect(x.saved?.haltPositionLots).toBe(SIZE);
      });

      for (const [what, change] of [["10 SOL more long", 1000], ["5 SOL short of it", -500], ["a fill that landed after the halt", SIZE]] as const) {
        it(`${what}: nothing is closed or cancelled, the grid stays halted as a position halt, and one neutral alert is raised`, async () => {
          const { x, e } = await halted("book");
          x.position += change;
          const before = x.position;
          const cancels = x.cancels;
          e.onPrice("SOL", T(87));
          await e.idle();
          e.onPrice("SOL", T(86.5));
          await e.idle();
          e.onPrice("SOL", T(87));
          await e.idle();
          expect(x.closes).toEqual([]);
          expect(x.position).toBe(before);
          expect(x.cancels).toBe(cancels);
          const g = e.state().grid!;
          expect(g.status).toBe("halted");
          expect(g.stoppedBy ?? null).toBeNull();
          expect(g.haltKind).toBe("position");
          expect(g.haltReason).toMatch(/is not the .+ lots it was when the grid halted/);
          expect(g.haltReason).not.toMatch(/by hand|outside the grid/);
          expect(x.saved).toMatchObject({ status: "halted", haltKind: "position" });
          expect(x.alerts).toHaveLength(1);
          expect(x.alerts[0]).toMatch(NEUTRAL);
        });
      }

      it("fills the stream missed before a book halt (Phoenix then cancelled the orders): the stop closes the position the halting check read", async () => {
        const f = fakeExchange();
        const e = new Engine(f.deps);
        await e.start({ ...CFG, stopBelow: 88 });
        f.x.fill(T(99), "missed:0"); // never reaches the engine
        f.x.book = [];
        await e.check();
        expect(e.state().grid).toMatchObject({ status: "halted", haltKind: "book", haltPositionLots: SIZE });
        f.x.alerts = [];
        e.onPrice("SOL", T(87));
        await e.idle();
        expect(f.x.closes).toEqual([`SOL sell ${SIZE}`]);
        expect(f.x.position).toBe(0);
        expect(e.state().grid).toMatchObject({ status: "stopped", stoppedBy: "stop-below" });
      });

      it("a restart between the halt and the stop keeps the stored figure", async () => {
        const f = fakeExchange();
        const e = new Engine(f.deps);
        await e.start({ ...CFG, stopBelow: 88 });
        f.x.fill(T(99), "missed:0");
        f.x.book = [];
        await e.check();
        expect(f.x.saved?.haltPositionLots).toBe(SIZE);
        const again = new Engine(f.deps);
        await again.resume();
        expect(again.state().grid).toMatchObject({ status: "halted", haltPositionLots: SIZE });
        again.onPrice("SOL", T(87));
        await again.idle();
        expect(f.x.closes).toEqual([`SOL sell ${SIZE}`]);
        expect(again.state().grid?.status).toBe("stopped");
      });

      it("a grid halted before the figure was stored falls back to the position the grid expects", async () => {
        const { x, e } = await halted("book");
        (e as unknown as { grid: GridState }).grid = { ...e.state().grid!, haltPositionLots: null };
        e.onPrice("SOL", T(87));
        await e.idle();
        expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
      });

      it("a close that may still land and did: the next attempt finds the position at its base and stops the grid with nothing to close", async () => {
        const { x, deps, e, tick } = await halted("book");
        const close = deps.closeMarket;
        deps.closeMarket = async (sym, side, lots) => (await close(sym, side, lots), { ok: false, error: "blockhash expired", mayLand: true });
        e.onPrice("SOL", T(87));
        await e.idle();
        expect(x.position).toBe(0);
        expect(e.state().grid?.status).toBe("halted");
        deps.closeMarket = close;
        tick(150_000);
        x.alerts = [];
        e.onPrice("SOL", T(87));
        await e.idle();
        expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
        expect(e.state().grid).toMatchObject({ status: "stopped", stoppedBy: "stop-below", haltKind: "book" });
        expect(x.alerts).toEqual(["stop-triggered: Stop price reached: SOL traded at 87. The halted grid was stopped; there was no position to close."]);
      });

      it("Stop with close on such a halted grid stops it and closes nothing, saying why", async () => {
        const { x, e } = await halted("book");
        x.position += 1000;
        const r = await e.stop({ close: true });
        expect(x.closes).toEqual([]);
        expect(e.state().grid?.status).toBe("stopped");
        expect(r.closed).toEqual({ nothing: expect.stringMatching(/not what it was when the grid halted/) });
      });

      it("Stop with close on a halted grid whose position matches still closes exactly the grid's part", async () => {
        const { x, e } = await halted("book", { stopBelow: 88 }, 300);
        const r = await e.stop({ close: true });
        expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
        expect(x.position).toBe(300);
        expect(r.closed).toMatchObject({ lots: SIZE, side: "sell" });
      });

      it("Stop with close after the position went back to its base: nothing to close", async () => {
        const { x, e } = await halted("book");
        x.position = 0;
        const r = await e.stop({ close: true });
        expect(x.closes).toEqual([]);
        expect(r.closed).toEqual({ nothing: "nothing to close" });
      });
    });

    it("a book check of a halted grid takes the book's mid as a trade: beyond the stop it closes the grid's part; with no stop price it reads nothing", async () => {
      const { x, deps, e } = await halted("book");
      deps.readBook = async (_s, _id, minSlot) => (x.bookMinSlots.push(minSlot), { orders: [], midTicks: T(87), top: { bidTicks: T(86.99), askTicks: T(87.01) }, slot: x.slot() });
      await e.check();
      await e.idle();
      expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
      expect(e.state().grid).toMatchObject({ status: "stopped", stoppedBy: "stop-below" });
      const none = await halted("book", {});
      const reads = none.x.bookMinSlots.length;
      await none.e.check();
      expect(none.x.bookMinSlots).toHaveLength(reads);
    });

    it("a halted grid's book check skips a mid from a one-sided book or a spread over 1 % of it, or a crossed book (a log line, no alert); a running grid's check is unchanged", async () => {
      const { x, deps, e } = await halted("book");
      for (const top of [null, { bidTicks: T(80), askTicks: T(94) }, { bidTicks: T(87.5), askTicks: T(86.5) }]) {
        deps.readBook = async (_s, _id, minSlot) => (x.bookMinSlots.push(minSlot), { orders: [], midTicks: T(87), top, slot: x.slot() });
        await e.check();
        await e.idle();
      }
      expect(x.closes).toEqual([]);
      expect(x.alerts).toEqual([]);
      expect(e.state().grid?.status).toBe("halted");
      expect(x.logs.filter((l) => /the book's mid is not used/.test(l))).toHaveLength(3);
      // a running grid: its check takes the mid as before, whatever the spread
      const f = fakeExchange();
      const r = new Engine(f.deps);
      await r.start({ ...CFG, stopBelow: 88 });
      const read = f.deps.readBook;
      f.deps.readBook = async (s, id, m) => ({ ...(await read(s, id, m)), midTicks: T(87), top: null });
      await r.check();
      await r.idle();
      expect(r.state().grid).toMatchObject({ status: "stopped", stoppedBy: "stop-below" });
    });

    it("a position halt (or one the mismatch made): the book check reads nothing", async () => {
      const { x, e } = await halted("position");
      const reads = x.bookMinSlots.length;
      await e.check();
      expect(x.bookMinSlots).toHaveLength(reads);
    });

    it("a halted grid with no stop prices: nothing", async () => {
      const { x, e } = await halted("book", {});
      e.onPrice("SOL", T(1));
      e.onPrice("SOL", T(500));
      await e.idle();
      expect(x.closes).toEqual([]);
      expect(x.alerts).toEqual([]);
      expect(e.state().grid?.status).toBe("halted");
    });

    it("a close that fails leaves the grid halted and the stop owed: tried again by the next trade beyond the stop after 30 s", async () => {
      const { x, deps, e, tick } = await halted("book");
      const close = deps.closeMarket;
      deps.closeMarket = async () => ({ ok: false, error: "would not fill" });
      e.onPrice("SOL", T(87));
      await e.idle();
      expect(e.state().grid?.status).toBe("halted");
      expect(x.position).toBe(SIZE);
      expect(x.alerts.at(-1)).toBe("stop-triggered: Stop price reached: SOL traded at 87. The halted grid's position could not be closed: the close FAILED (would not fill): the position is still open. The bot tries again on the next trade beyond the stop price after 30 s; or press Stop.");
      const attempts = x.alerts.filter((a) => a.startsWith("close-failed")).length;
      expect(attempts).toBe(4); // the first and three more, as after a running grid's stop
      deps.closeMarket = close;
      tick(29_000);
      e.onPrice("SOL", T(87));
      await e.idle();
      expect(x.closes).toEqual([]);
      expect(e.state().grid?.status).toBe("halted");
      tick(1_000);
      e.onPrice("SOL", T(87));
      await e.idle();
      expect(x.closes).toEqual([`SOL sell ${SIZE}`]);
      expect(e.state().grid).toMatchObject({ status: "stopped", stoppedBy: "stop-below" });
    });
  });

  describe("a halt whose cancel-all fails", () => {
    it("is tried three more times, 2 s apart; still failing, the halt's reason says so and the stored grid keeps it", async () => {
      const { x, deps } = fakeExchange();
      const e = new Engine(deps);
      await e.start(CFG);
      const sleeps: number[] = [];
      deps.sleep = async (ms) => void sleeps.push(ms);
      let tries = 0;
      deps.cancelAll = async () => {
        tries++;
        throw new Error("rpc down");
      };
      x.book.push({ side: "buy", priceTicks: T(105), remainingLots: SIZE });
      await e.check();
      expect(tries).toBe(4);
      expect(sleeps.filter((m) => m === 2_000).length).toBeGreaterThanOrEqual(3);
      expect(e.state().grid?.haltReason).toMatch(/ \(its orders could NOT be cancelled: press Stop to cancel them\)$/);
      expect(x.saved?.haltReason).toBe(e.state().grid?.haltReason);
    });

    it("succeeding on a retry, the reason is left as it is", async () => {
      const { x, deps } = fakeExchange();
      const e = new Engine(deps);
      await e.start(CFG);
      const cancel = deps.cancelAll;
      let fails = 2;
      deps.cancelAll = async (s) => (fails-- > 0 ? Promise.reject(new Error("rpc down")) : cancel(s));
      x.book.push({ side: "buy", priceTicks: T(105), remainingLots: SIZE });
      await e.check();
      expect(e.state().grid?.status).toBe("halted");
      expect(e.state().grid?.haltReason).not.toMatch(/could NOT be cancelled/);
      expect(x.book).toEqual([]);
    });

    it("a Start that cannot go on, and a resume of a starting grid, say so too", async () => {
      const a = fakeExchange();
      a.deps.resolveTraderId = async () => null;
      const cancel = a.deps.cancelAll;
      let calls = 0;
      // Start's own first cancel goes through; the halt's do not
      a.deps.cancelAll = async (sym) => (calls++ === 0 ? cancel(sym) : Promise.reject(new Error("rpc down")));
      const e = new Engine(a.deps);
      await e.start(CFG);
      expect(e.state().grid?.haltReason).toBe("could not find our orders on the book after placing them (trader id unknown) (its orders could NOT be cancelled: press Stop to cancel them)");
      const g = buildGrid(CFG, MARKET, 100.3, 0) as GridState;
      const b = fakeExchange({ saved: { ...g, status: "starting", traderId: null } });
      b.deps.cancelAll = async () => {
        throw new Error("rpc down");
      };
      const r = new Engine(b.deps);
      await r.resume();
      expect(r.state().grid?.haltReason).toBe("the process stopped while the grid was starting (its orders could NOT be cancelled: press Stop to cancel them)");
      expect(b.x.saved?.status).toBe("halted");
    });
  });

  it("while a stop is owed, a stream fill is applied and saved but its counter order is not placed", async () => {
    const { x, deps } = fakeExchange();
    let now = 1_000_000;
    deps.now = () => now;
    const e = new Engine(deps);
    await e.start({ ...CFG, stopBelow: 88 });
    const save = deps.save;
    let failStopped = true;
    deps.save = async (s, sync) => (s.status === "stopped" && failStopped ? Promise.reject(new Error("database down")) : save(s, sync));
    // the stop's cancel goes out, its save fails: owed
    const realCancel = deps.cancelAll;
    deps.cancelAll = async (sym) => {
      const slot = await realCancel(sym);
      x.book = [{ side: "buy", priceTicks: T(99), remainingLots: SIZE }]; // one order the cancel missed (in flight)
      return slot;
    };
    e.onPrice("SOL", T(87));
    await e.idle();
    expect(e.state().grid?.status).toBe("running");
    deps.cancelAll = realCancel;
    x.placed = [];
    await e.onFill(x.fill(T(99), "owed:0"));
    expect(e.state().grid?.e).toBe(9);
    expect(x.saved?.e).toBe(9);
    expect(x.placed).toEqual([]);
    expect(x.logs.join("\n")).toMatch(/fill: buy 0\.49 @ 99; no counter order: the grid is being stopped/);
    failStopped = false;
    now += 30_000;
    e.onPrice("SOL", T(87));
    await e.idle();
    expect(e.state().grid?.status).toBe("stopped");
  });

  it("a user's Stop whose save fails after its cancel: the next check halts saying so, not 'wrong trader id'", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(CFG);
    const save = deps.save;
    deps.save = async () => {
      throw new Error("database down");
    };
    await expect(e.stop()).rejects.toThrow(/database down/);
    expect(x.book).toEqual([]);
    expect(e.state().grid?.status).toBe("running");
    deps.save = save;
    await e.check();
    expect(e.state().grid).toMatchObject({ status: "halted", haltKind: "book", haltReason: "a Stop cancelled this grid's orders but could not be saved (the database was unavailable); press Stop again" });
    expect(x.saved?.haltReason).toBe("a Stop cancelled this grid's orders but could not be saved (the database was unavailable); press Stop again");
  });
});

describe("start in long or short mode", () => {
  const LONG = { ...CFG, mode: "long" as const };
  it("opens before any limit order", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    expect(await e.start(LONG)).toEqual({ ok: true });
    expect(x.opens).toEqual([{ side: "buy", lots: 490 }]);
    expect(x.order.indexOf("open")).toBeGreaterThan(x.order.indexOf("save"));
    expect(x.order.indexOf("open")).toBeLessThan(x.order.indexOf("place"));
    expect(x.saved?.status).toBe("running");
    expect(x.position).toBe(490);
    expect(gridPnl(e.state().grid!, null).positionLots).toBe(490);
  });

  it("a short grid sells its opening", async () => {
    const { x, deps } = fakeExchange();
    expect(await new Engine(deps).start({ ...CFG, mode: "short" })).toEqual({ ok: true });
    expect(x.opens).toEqual([{ side: "sell", lots: 490 }]);
    expect(x.position).toBe(-490);
  });

  it("records the opening fill", async () => {
    const { x, deps } = fakeExchange();
    deps.takerFill = async () => ({ side: "buy", lots: 490, quoteUsd: 491.6, feeUsd: 0.25 });
    const e = new Engine(deps);
    await e.start(LONG);
    const g = e.state().grid!;
    expect(g.cashUsd).toBeCloseTo(-491.6, 6);
    expect(g.feesUsd).toBeCloseTo(0.25, 6);
    expect(g.fills.at(-1)).toMatchObject({ side: "buy", lots: 490, via: "open", seq: "open:open-sig", sig: "open-sig" });
    expect(x.saved?.fills.at(-1)?.via).toBe("open");
  });

  it("books the opening at the mark when its fill can't be read", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(LONG);
    expect(e.state().grid!.cashUsd).toBeCloseTo(-4.9 * 100.3, 6);
    expect(x.logs.some((l) => /estimated/.test(l))).toBe(true);
  });

  it("a refused open buys nothing and leaves Start free", async () => {
    const { x, deps } = fakeExchange();
    const open = deps.openMarket;
    deps.openMarket = async () => ({ ok: false, error: "would not fill" });
    const e = new Engine(deps);
    const r = await e.start(LONG);
    expect(r).toEqual({ error: expect.stringMatching(/3 ticks/) });
    expect(x.placed).toHaveLength(0);
    expect(x.position).toBe(0);
    expect(x.saved).toMatchObject({ status: "stopped", stoppedBy: "open-failed", closed: true });
    expect(x.saved?.haltReason).toMatch(/would not fill/);
    deps.openMarket = open;
    expect(await e.start(LONG)).toEqual({ ok: true });
    expect(x.position).toBe(490);
  });

  it("an unconfirmed open that landed halts with no halt position; Stop closes the opening", async () => {
    const { x, deps } = fakeExchange();
    deps.openMarket = async (_s, _side, lots) => ((x.position += lots), { ok: false, error: "status unreadable", mayLand: true });
    const e = new Engine(deps);
    expect(await e.start(LONG)).toHaveProperty("error");
    expect(x.placed).toHaveLength(0);
    expect(x.saved).toMatchObject({ status: "halted", haltKind: "startup" });
    expect(x.saved?.haltPositionLots ?? null).toBeNull();
    expect(x.alerts.some((a) => a.startsWith("close-unconfirmed"))).toBe(true);
    await e.stop({ close: true });
    expect(x.closes).toEqual(["SOL sell 490"]);
    expect(x.position).toBe(0);
  });

  it("an unconfirmed open is booked at its level while halted, so the P&L shows no fake profit", async () => {
    const { x, deps } = fakeExchange();
    deps.openMarket = async (_s, _side, lots) => ((x.position += lots), { ok: false, error: "status unreadable", mayLand: true });
    const e = new Engine(deps);
    await e.start(LONG);
    const g = e.state().grid!;
    expect(g.cashUsd).toBeCloseTo(-4.9 * 100, 6);
    expect(Math.abs(gridPnl(g, T(100)).totalUsd)).toBeLessThan(0.01);
  });

  it("an unconfirmed open that never landed: Stop finds the base and takes the booking back", async () => {
    const { x, deps } = fakeExchange();
    deps.openMarket = async () => ({ ok: false, error: "status unreadable", mayLand: true });
    const e = new Engine(deps);
    await e.start(LONG);
    await e.stop({ close: true });
    const g = e.state().grid!;
    expect(g.status).toBe("stopped");
    expect(gridPnl(g, T(100)).positionLots).toBe(0);
    expect(g.cashUsd).toBeCloseTo(0, 9);
    expect(g.feesUsd).toBeCloseTo(0, 9);
  });

  it("an opening order that threw may have landed: the grid halts, it is not refused", async () => {
    const { x, deps } = fakeExchange();
    deps.openMarket = async () => {
      throw new Error("send threw after signing");
    };
    const e = new Engine(deps);
    expect(await e.start(LONG)).toHaveProperty("error");
    expect(x.saved).toMatchObject({ status: "halted", haltKind: "startup" });
    expect(x.saved?.haltPositionLots ?? null).toBeNull();
  });

  it("a restart during a long Start whose opening landed unrecorded halts with it booked and no halt position", async () => {
    const built = buildGrid(LONG, MARKET, 100.3, 0);
    if ("error" in built) throw new Error(built.error);
    const { x, deps } = fakeExchange({ saved: { ...built, status: "starting" } });
    x.position = 490;
    const e = new Engine(deps);
    await e.resume();
    const g = e.state().grid!;
    expect(g).toMatchObject({ status: "halted", haltKind: "startup" });
    expect(g.haltPositionLots ?? null).toBeNull();
    expect(Math.abs(gridPnl(g, T(100)).totalUsd)).toBeLessThan(0.01);
    await e.stop({ close: true });
    expect(x.closes).toEqual(["SOL sell 490"]);
  });

  it("an unconfirmed open that never landed: Stop closes nothing", async () => {
    const { x, deps } = fakeExchange();
    deps.openMarket = async () => ({ ok: false, error: "status unreadable", mayLand: true });
    const e = new Engine(deps);
    await e.start(LONG);
    await e.stop({ close: true });
    expect(x.closes).toEqual([]);
  });

  it("a startup halt after the open (trader id unknown): Stop closes the opening", async () => {
    const { x, deps } = fakeExchange();
    deps.resolveTraderId = async () => null;
    const e = new Engine(deps);
    expect(await e.start(LONG)).toHaveProperty("error");
    expect(x.saved?.status).toBe("halted");
    await e.stop({ close: true });
    expect(x.closes).toEqual(["SOL sell 490"]);
  });

  it("leaves a position held before start out", async () => {
    const { x, deps } = fakeExchange();
    x.position = 300;
    const e = new Engine(deps);
    await e.start(LONG);
    expect(x.position).toBe(790);
    await e.stop({ close: true });
    expect(x.closes).toEqual(["SOL sell 490"]);
    expect(x.position).toBe(300);
  });

  it("a long grid at the top level sends no opening", async () => {
    const { x, deps } = fakeExchange();
    deps.mark = async () => 109.9;
    expect(await new Engine(deps).start(LONG)).toEqual({ ok: true });
    expect(x.opens).toEqual([]);
  });

  it("a book check after the open does not halt", async () => {
    const { x, deps } = fakeExchange();
    const e = new Engine(deps);
    await e.start(LONG);
    await e.check();
    expect(e.state().grid).toMatchObject({ status: "running", e: 10 });
    expect(x.bookMinSlots.at(-1)).toBeGreaterThanOrEqual(101);
  });

  it("the Start check counts the opening", async () => {
    const m = { ...MARKET, tierMaxLots: undefined };
    const at = (mode: "neutral" | "long") => {
      const g = buildGrid({ ...CFG, mode }, m, 100.3, 0);
      if ("error" in g) throw new Error(g.error);
      return smallestBudgetUsd(withOpening(g, T(100.3), m.takerFee), T(100.3))!;
    };
    const budget = Math.round(((at("neutral") + at("long")) / 2) * 100) / 100;
    expect(at("long")).toBeGreaterThan(at("neutral"));
    const { x, deps } = fakeExchange();
    expect(await new Engine(deps).start({ ...CFG, mode: "neutral", marginBudgetUsd: budget })).toEqual({ ok: true });
    const b = fakeExchange();
    expect(await new Engine(b.deps).start({ ...LONG, marginBudgetUsd: budget })).toHaveProperty("error");
    expect(b.x.opens).toEqual([]);
    expect(x.opens).toEqual([]);
  });

  it("a neutral grid sends no opening", async () => {
    const { x, deps } = fakeExchange();
    await new Engine(deps).start(CFG);
    expect(x.opens).toEqual([]);
  });
});
