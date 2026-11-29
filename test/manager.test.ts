import { describe, expect, it } from "vitest";
import type { GridConfig, PlaceAction } from "../src/grid.js";
import type { GridManager } from "../src/manager.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import { CFG, T } from "./fakeExchange.js";
import { flush, setup } from "./fakeChain.js";

const cfg = (symbol: string, over: Partial<GridConfig> = {}): GridConfig => ({ ...CFG, symbol, ...over });
const placesOf = (p: PlaceAction[]) => p.map((a) => `${a.side}@${a.level}`);
const grid = (mgr: GridManager, symbol: string) => mgr.live().find((g) => g.state.config.symbol === symbol);

describe("GridManager", () => {
  it("two grids on two markets run side by side", async () => {
    const { chain, stream, mgr } = await setup();
    const a = await mgr.start(cfg("SOL"));
    const b = await mgr.start(cfg("BTC"));
    expect(a).toEqual({ ok: true, id: expect.any(Number) });
    expect(b).toEqual({ ok: true, id: expect.any(Number) });
    expect(mgr.live().map((g) => [g.state.config.symbol, g.state.status])).toEqual([["SOL", "running"], ["BTC", "running"]]);
    expect(chain.markets.SOL!.placed).toHaveLength(20);
    expect(chain.markets.BTC!.placed).toHaveLength(20);
    expect(stream.sets.at(-1)).toEqual(["BTC", "SOL"]);
    expect(stream.current.find((m) => m.symbol === "BTC")?.orderbook).toBe("bookBTC");
    chain.markets.SOL!.placed = [];
    chain.markets.BTC!.placed = [];
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    mgr.routeFill("BTC", chain.fill("BTC", T(101), "b1:0"));
    await flush();
    expect(placesOf(chain.markets.SOL!.placed)).toEqual(["sell@10"]);
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["buy@10"]);
    mgr.close();
  });

  it("a fill on SOL changes only the SOL grid", async () => {
    const { chain, mgr, store } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    const btc = JSON.stringify(grid(mgr, "BTC"));
    const btcRow = JSON.stringify(await store.getGrid(grid(mgr, "BTC")!.id));
    chain.markets.BTC!.placed = [];
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    mgr.routeTrades("SOL", [{ signature: "t1", slot: chain.slot(), takerSide: "sell", lots: 49, priceTicks: T(99), ours: true }]);
    await flush();
    expect(grid(mgr, "SOL")!.state.e).toBe(9);
    expect(JSON.stringify(grid(mgr, "BTC"))).toBe(btc);
    expect(JSON.stringify(await store.getGrid(grid(mgr, "BTC")!.id))).toBe(btcRow);
    expect(chain.markets.BTC!.placed).toEqual([]);
    mgr.close();
  });

  it("a second grid on a market with a live one is refused", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    const cancels = chain.markets.SOL!.cancels;
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: "a grid is already running on SOL; stop it first" });
    expect(chain.markets.SOL!.placed).toHaveLength(20);
    expect(chain.markets.SOL!.cancels).toBe(cancels);
    mgr.close();
  });

  it("two starts on one market at once: the second is refused, nothing of it placed", async () => {
    const { chain, mgr } = await setup();
    const [a, b] = await Promise.all([mgr.start(cfg("SOL")), mgr.start(cfg("SOL"))]);
    expect(a).toEqual({ ok: true, id: expect.any(Number) });
    expect(b).toEqual({ error: "a grid is already running on SOL; stop it first" });
    expect(chain.markets.SOL!.placed).toHaveLength(20);
    mgr.close();
  });

  it("an unknown or inactive market is refused", async () => {
    const { mgr } = await setup();
    expect(await mgr.start(cfg("ETH"))).toEqual({ error: "unknown market ETH" });
    mgr.close();
  });

  it("the grid count is capped at maxGrids", async () => {
    const { chain, mgr } = await setup({ maxGrids: 1 });
    await mgr.start(cfg("SOL"));
    expect(await mgr.start(cfg("BTC"))).toEqual({ error: "1 grid is live, the most allowed (maxGrids); stop one first" });
    expect(chain.markets.BTC!.placed).toEqual([]);
    expect(chain.markets.BTC!.cancels).toBe(0);
    mgr.close();
  });

  it("a halted grid counts toward maxGrids and must be cleared before its market takes a new one", async () => {
    const { chain, timers, mgr } = await setup({ maxGrids: 1 });
    await mgr.start(cfg("SOL"));
    chain.move("SOL", 7);
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(await mgr.start(cfg("BTC"))).toEqual({ error: "1 grid is live, the most allowed (maxGrids); stop one first" });
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: "clear the halted SOL grid first (Stop cancels its orders and lets you close or keep the position)" });
    // the halted grid's feed is closed: no timer of it is left
    expect(timers.live()).toEqual([]);
    expect(await mgr.stop(grid(mgr, "SOL")!.id, {})).toEqual({ ok: true });
    await flush();
    expect(mgr.live()).toEqual([]);
    expect(await mgr.start(cfg("SOL"))).toEqual({ ok: true, id: expect.any(Number) });
    mgr.close();
  });

  it("a halt on SOL leaves BTC running, its feed and its stream filter in place", async () => {
    const { chain, stream, timers, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    chain.move("SOL", 7);
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(grid(mgr, "BTC")!.state.status).toBe("running");
    expect(stream.sets.at(-1)).toEqual(["BTC"]);
    // BTC's periodic check and nothing of SOL's
    expect(timers.live().filter((t) => t.ms !== 2_000).map((t) => t.ms)).toEqual([150_000]);
    chain.markets.BTC!.placed = [];
    mgr.routeFill("BTC", chain.fill("BTC", T(99), "b1:0"));
    await flush();
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["sell@10"]);
    mgr.close();
  });

  it("a chain call that throws for SOL never stops BTC filling and placing", async () => {
    const { chain, stream, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    chain.broken.add("SOL");
    chain.markets.SOL!.placed = [];
    chain.markets.BTC!.placed = [];
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    mgr.routeFill("BTC", chain.fill("BTC", T(99), "b1:0"));
    mgr.connected();
    await flush();
    expect(chain.markets.SOL!.placed).toEqual([]);
    expect(chain.markets.SOL!.logs.join("\n")).toMatch(/SOL chain is broken/);
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["sell@10"]);
    expect(stream.sets.at(-1)).toEqual(["BTC", "SOL"]);
    // a later BTC fill still goes through
    chain.markets.BTC!.placed = [];
    mgr.routeFill("BTC", chain.fill("BTC", T(98), "b2:0"));
    await flush();
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["sell@9"]);
    mgr.close();
  });

  it("an ambiguous transaction asks both markets for an early check and applies nothing", async () => {
    const { chain, timers, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    timers.fire(2_000);
    await flush();
    const reads = { SOL: chain.markets.SOL!.bookReads, BTC: chain.markets.BTC!.bookReads };
    const placed = { SOL: chain.markets.SOL!.placed.length, BTC: chain.markets.BTC!.placed.length };
    mgr.ambiguous(["BTC", "SOL"]);
    expect(timers.live().filter((t) => t.ms === 2_000)).toHaveLength(2);
    timers.fire(2_000);
    await flush();
    expect(chain.markets.SOL!.bookReads).toBe(reads.SOL + 1);
    expect(chain.markets.BTC!.bookReads).toBe(reads.BTC + 1);
    expect(chain.markets.SOL!.placed).toHaveLength(placed.SOL);
    expect(chain.markets.BTC!.placed).toHaveLength(placed.BTC);
    mgr.close();
  });

  it("stopping one grid drops its market from the stream and keeps the other", async () => {
    const { chain, stream, timers, mgr } = await setup();
    const a = await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    expect(await mgr.stop((a as { id: number }).id, {})).toEqual({ ok: true });
    expect(stream.sets.at(-1)).toEqual(["BTC"]);
    await flush();
    expect(mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    expect(timers.live().filter((t) => t.ms !== 2_000).map((t) => t.ms)).toEqual([150_000]);
    // a late SOL fill reaches nothing
    chain.markets.SOL!.book.push({ side: "buy", priceTicks: T(99), remainingLots: 49 });
    const placed = chain.markets.SOL!.placed.length;
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "late:0"));
    await flush();
    expect(chain.markets.SOL!.placed).toHaveLength(placed);
    expect(await mgr.stop(9_999, {})).toEqual({ error: "no live grid 9999", status: 404 });
    mgr.close();
  });

  it("a Stop whose save fails keeps the grid, its feed and its market, even when another grid changed meanwhile", async () => {
    const store = new MemoryStore();
    const save = store.saveGrid.bind(store);
    let failStop = true;
    let during: () => void = () => undefined;
    store.saveGrid = async (id, s, sync) => {
      if (s.status === "stopped" && failStop) {
        failStop = false;
        during();
        await flush();
        throw new Error("database down");
      }
      return save(id, s, sync);
    };
    const { chain, stream, mgr } = await setup({ store });
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    await mgr.start(cfg("BTC"));
    // a BTC fill lands while SOL's stop is being saved
    during = () => mgr.routeFill("BTC", chain.fill("BTC", T(99), "b1:0"));
    await expect(mgr.stop(sol.id, {})).rejects.toThrow("database down");
    await flush();
    expect(mgr.live().map((g) => [g.state.config.symbol, g.state.status])).toEqual([["SOL", "running"], ["BTC", "running"]]);
    expect(stream.sets.at(-1)).toEqual(["BTC", "SOL"]);
    chain.markets.SOL!.book.push({ side: "buy", priceTicks: T(99), remainingLots: 49 });
    chain.markets.SOL!.placed = [];
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    expect(placesOf(chain.markets.SOL!.placed)).toEqual(["sell@10"]);
    // Stop pressed again works
    expect(await mgr.stop(sol.id, {})).toEqual({ ok: true });
    await flush();
    expect(mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    mgr.close();
  });

  it("a stop price stopping a grid drops it like a Stop", async () => {
    const { stream, mgr } = await setup();
    await mgr.start(cfg("SOL", { stopBelow: 95 }));
    await mgr.start(cfg("BTC"));
    mgr.routeTrades("SOL", [{ signature: "t", slot: 1, takerSide: "sell", lots: 1, priceTicks: T(94), ours: false }]);
    await flush();
    expect(stream.sets.at(-1)).toEqual(["BTC"]);
    expect(mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    mgr.close();
  });

  it("resumeAll picks up every live grid from the store and checks each", async () => {
    const first = await setup();
    await first.mgr.start(cfg("SOL"));
    await first.mgr.start(cfg("BTC"));
    first.mgr.close();
    const { chain } = first;
    // the SOL grid filled while no process ran
    chain.fill("SOL", T(99), "down:0");
    const placed = { SOL: chain.markets.SOL!.placed.length, BTC: chain.markets.BTC!.placed.length };
    const reads = { SOL: chain.markets.SOL!.bookReads, BTC: chain.markets.BTC!.bookReads };
    const second = await setup({ chain, store: first.store });
    await second.mgr.resumeAll();
    expect(second.mgr.live().map((g) => [g.state.config.symbol, g.state.status, g.state.e])).toEqual([["SOL", "running", 9], ["BTC", "running", 10]]);
    expect(chain.markets.SOL!.bookReads).toBeGreaterThan(reads.SOL);
    expect(chain.markets.BTC!.bookReads).toBeGreaterThan(reads.BTC);
    expect(placesOf(chain.markets.SOL!.placed.slice(placed.SOL))).toEqual(["sell@10"]);
    expect(chain.markets.BTC!.placed).toHaveLength(placed.BTC);
    expect(second.stream.sets).toEqual([["BTC", "SOL"]]);
    // staggered: the two periodic checks half a period apart
    expect(second.timers.live().filter((t) => t.ms !== 2_000).map((t) => t.ms).sort()).toEqual([150_000, 300_000]);
    second.mgr.close();
  });

  it("the second grid's budget is checked against what the first left unallocated", async () => {
    const { chain, mgr } = await setup();
    chain.collateral = 1500;
    await mgr.start(cfg("SOL", { marginBudgetUsd: 1000 }));
    expect(mgr.allocated()).toBe(1000);
    const r = await mgr.start(cfg("BTC", { marginBudgetUsd: 1000 }));
    expect(r).toEqual({ error: expect.stringMatching(/^the budget \$1000\.00 is more than the vault has free: .* \$1000\.00 is set aside for the running grids, \$500\.00 is free/) });
    expect(chain.markets.BTC!.placed).toEqual([]);
    expect(await mgr.start(cfg("BTC", { marginBudgetUsd: 400 }))).toEqual({ ok: true, id: expect.any(Number) });
    expect(mgr.allocated()).toBe(1400);
    mgr.close();
  });

  it("one account read serves the checks of both markets", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    chain.accountReads = 0;
    mgr.connected();
    await flush();
    expect(chain.markets.SOL!.bookReads).toBeGreaterThan(0);
    expect(chain.accountReads).toBe(1);
    mgr.close();
  });

  it("a start whose create committed but whose reply was lost is cleared by the next start", async () => {
    const store = new MemoryStore();
    const create = store.createGrid.bind(store);
    let lose = true;
    store.createGrid = async (...a) => {
      const id = await create(...a);
      if (lose) {
        lose = false;
        throw new Error("connection terminated");
      }
      return id;
    };
    const { chain, mgr, stream } = await setup({ store });
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: "could not save the grid: connection terminated" });
    expect(mgr.live()).toEqual([]);
    const [orphan] = await store.listGrids(1, { limit: 1 });
    expect(orphan!.state.status).toBe("starting");
    const cancels = chain.markets.SOL!.cancels;
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: "a previous start on SOL did not finish and was cancelled; press Start again" });
    expect(chain.markets.SOL!.cancels).toBeGreaterThan(cancels);
    expect((await store.getGrid(orphan!.id))!.state.status).toBe("stopped");
    expect(chain.markets.SOL!.placed).toEqual([]);
    expect(stream.sets).toEqual([]);
    expect(await mgr.start(cfg("SOL"))).toEqual({ ok: true, id: expect.any(Number) });
    mgr.close();
  });

  it("close-position goes to the market's grid, or to an engine of its own when the market has none", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    expect(await mgr.closePosition("SOL")).toEqual({ status: 409, error: "stop the grid first: it is running on this market" });
    chain.move("BTC", 30);
    expect(await mgr.closePosition("BTC")).toEqual({ lots: 30, side: "sell", signature: "closeBTC" });
    expect(chain.markets.BTC!.position).toBe(0);
    expect(await mgr.closePosition("ETH")).toEqual({ status: 400, error: "unknown market ETH" });
    mgr.close();
  });

  it("a grid's log lines go to the store as its events", async () => {
    const { mgr, store } = await setup();
    const r = (await mgr.start(cfg("SOL"))) as { id: number };
    await flush();
    const events = await store.events(r.id, { limit: 50 });
    expect(events.map((e) => e.message).join("\n")).toMatch(/orders placed; trader id 7/);
    mgr.close();
  });
});
