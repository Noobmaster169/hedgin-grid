import { describe, expect, it } from "vitest";
import type { GridConfig, PlaceAction } from "../src/grid.js";
import type { GridManager } from "../src/manager.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import type { OrderTxRow, StoredGrid } from "../src/store/store.js";
import { allocatedUsd } from "../src/margin.js";
import { CFG, T } from "./fakeExchange.js";
import { buildGrid, type GridState } from "../src/grid.js";
import { BTC, ETH, SOL, flush, setup } from "./fakeChain.js";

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
    const inactive = await setup({ markets: () => [SOL, { ...BTC, active: false }] });
    expect(await inactive.mgr.start(cfg("BTC"))).toEqual({ error: "market BTC is not active" });
    expect(inactive.chain.markets.BTC!.cancels).toBe(0);
    inactive.mgr.close();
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
    expect(second.timers.live().filter((t) => t.ms !== 2_000).map((t) => t.ms).sort((a, b) => a - b)).toEqual([0, 150_000]);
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
    expect(await mgr.closePosition("BTC")).toEqual({ lots: 30, side: "sell", signature: expect.stringMatching(/^closeBTC/) });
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

  it("an unfinished start whose clearing fails is kept as a halted grid until its Stop clears it", async () => {
    const store = new MemoryStore();
    const create = store.createGrid.bind(store);
    const save = store.saveGrid.bind(store);
    let lose = true;
    let failStop = true;
    store.createGrid = async (...a) => {
      const id = await create(...a);
      if (lose) {
        lose = false;
        throw new Error("connection terminated");
      }
      return id;
    };
    store.saveGrid = async (id, st, sync) => {
      if (st.status === "stopped" && failStop) {
        failStop = false;
        throw new Error("database down");
      }
      return save(id, st, sync);
    };
    const { chain, mgr, accountId } = await setup({ store });
    await mgr.start(cfg("SOL"));
    const [orphan] = await store.listGrids(accountId, { limit: 1 });
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: "a previous start on SOL did not finish and could not be cancelled yet; clear the halted SOL grid" });
    expect(mgr.live().map((g) => [g.id, g.state.config.symbol, g.state.status])).toEqual([[orphan!.id, "SOL", "halted"]]);
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: "clear the halted SOL grid first (Stop cancels its orders and lets you close or keep the position)" });
    expect(chain.markets.SOL!.placed).toEqual([]);
    expect(await mgr.stop(orphan!.id, {})).toEqual({ ok: true });
    await flush();
    expect(mgr.live()).toEqual([]);
    expect((await store.getGrid(orphan!.id))!.state.status).toBe("stopped");
    const r = (await mgr.start(cfg("SOL"))) as { id: number };
    expect(r).toEqual({ ok: true, id: expect.any(Number) });
    expect((await store.listGrids(accountId, { live: true, limit: 10 })).map((g) => g.id)).toEqual([r.id]);
    mgr.close();
  });

  it("resumeAll with two rows on one market keeps the running one and closes the other without touching the market", async () => {
    const first = await setup();
    const { chain, store, accountId } = first;
    const halted = { ...(buildGrid(CFG, SOL, 100.3, 1) as GridState), status: "halted" as const, haltKind: "position" as const, haltReason: "position changed", traderId: 7 };
    const sync = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };
    const old = await store.createGrid(accountId, halted, sync);
    const running = (await first.mgr.start(cfg("SOL"))) as { id: number };
    first.mgr.close();
    expect(running.id).toBeGreaterThan(old);
    const cancels = chain.markets.SOL!.cancels;
    const second = await setup({ chain, store });
    await second.mgr.resumeAll();
    expect(second.mgr.live().map((g) => [g.id, g.state.status])).toEqual([[running.id, "running"]]);
    expect((await store.getGrid(old))!.state.status).toBe("stopped");
    expect((await store.getGrid(old))!.state.stoppedBy).toBe("user");
    expect(chain.markets.SOL!.cancels).toBe(cancels);
    expect(chain.markets.SOL!.book).toHaveLength(20);
    expect(second.alerts).toEqual([`duplicate-grid: two grids were stored for SOL: #${old} was closed without touching the market; #${running.id} continues`]);
    expect(second.stream.sets).toEqual([["SOL"]]);
    second.mgr.close();
  });

  it("an unfinished start whose row its engine cannot take up is not kept: the next start tries the clearing again", async () => {
    const store = new MemoryStore();
    const create = store.createGrid.bind(store);
    const load = store.loadGrids.bind(store);
    let lose = true;
    store.createGrid = async (...a) => {
      const id = await create(...a);
      if (lose) {
        lose = false;
        throw new Error("connection terminated");
      }
      return id;
    };
    // the orphan's stored state is one its engine cannot read: resume ends with no grid
    store.loadGrids = async (...a) => (await load(...a)).map((r) => ({ ...r, state: { ...r.state, fills: 5 as unknown as GridState["fills"] } }));
    const { mgr } = await setup({ store });
    await mgr.start(cfg("SOL"));
    const again = "a previous start on SOL did not finish and could not be cancelled yet; press Start again";
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: again });
    expect(mgr.live()).toEqual([]);
    // not held by an engine with no grid: the clearing is tried again, not "already running"
    expect(await mgr.start(cfg("SOL"))).toEqual({ error: again });
    mgr.close();
  });

  it("resumeAll whose closing of a second row fails raises the duplicate-grid alert and leaves it to the next start", async () => {
    const first = await setup();
    const { chain, store, accountId } = first;
    const halted = { ...(buildGrid(CFG, SOL, 100.3, 1) as GridState), status: "halted" as const, haltKind: "position" as const, haltReason: "position changed", traderId: 7 };
    const sync = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };
    const old = await store.createGrid(accountId, halted, sync);
    const running = (await first.mgr.start(cfg("SOL"))) as { id: number };
    first.mgr.close();
    const save = store.saveGrid.bind(store);
    store.saveGrid = async (id, s, sy) => {
      if (id === old) throw new Error("database down");
      return save(id, s, sy);
    };
    const second = await setup({ chain, store });
    await second.mgr.resumeAll();
    expect(second.mgr.live().map((g) => [g.id, g.state.status])).toEqual([[running.id, "running"]]);
    expect((await store.getGrid(old))!.state.status).toBe("halted");
    expect(second.alerts).toEqual([`duplicate-grid: two grids were stored for SOL: #${old} could not be closed and is left out; closing it is retried at the next start (#${running.id} continues): database down`]);
    second.mgr.close();
  });

  it("a grid whose market left the refreshed list still cancels, reads its position and stops", async () => {
    let list = [SOL, BTC];
    const { chain, mgr } = await setup({ markets: () => list });
    const r = (await mgr.start(cfg("SOL"))) as { id: number };
    list = [BTC];
    const cancels = chain.markets.SOL!.cancels;
    expect(await mgr.stop(r.id, { close: true })).toEqual({ ok: true, closed: { nothing: expect.any(String) } });
    expect(chain.markets.SOL!.cancels).toBe(cancels + 1);
    mgr.close();
  });

  it("a feed's error is stored as an event of its grid", async () => {
    const { mgr, store, hub } = await setup();
    const r = (await mgr.start(cfg("SOL"))) as { id: number };
    hub.addTrades = () => {
      throw new Error("hub down");
    };
    mgr.routeTrades("SOL", [{ signature: "t", slot: 1, takerSide: "buy", lots: 1, priceTicks: T(100), ours: false }]);
    await flush();
    const events = await store.events(r.id, { limit: 50 });
    expect(events.find((e) => e.kind === "error")?.message).toMatch(/SOL: the trades list failed: hub down/);
    mgr.close();
  });
});

/** Every order_tx write of a store, in order, into `order` (shared with the chain's `wire:` entries). */
function recording(store: MemoryStore, order: string[]) {
  const rows: OrderTxRow[] = [];
  const sent = store.orderTxSent.bind(store);
  const settled = store.orderTxSettled.bind(store);
  store.orderTxSent = async (row) => {
    const id = await sent(row);
    order.push(`row:${row.signature}`);
    rows.push({ ...row, id, status: "sent", slot: null, error: null, settledAt: null });
    return id;
  };
  store.orderTxSettled = async (sig, r) => {
    await settled(sig, r);
    order.push(`settled:${sig}`);
    const row = rows.find((x) => x.signature === sig);
    if (row) Object.assign(row, { status: r.status, slot: r.slot ?? null, error: r.error ?? null, settledAt: r.at });
  };
  return rows;
}

describe("sent transactions", () => {
  it("a place is recorded as sent, with its levels, before it is sent, and as confirmed with its slot after", async () => {
    const store = new MemoryStore();
    const order: string[] = [];
    const rows = recording(store, order);
    const { chain, mgr } = await setup({ store });
    chain.order = order;
    const { id } = (await mgr.start(cfg("SOL"))) as { id: number };
    await flush();
    // Start's 20 orders, as many to a transaction as fit; the cancel-all before the grid had a row is not recorded
    expect(chain.markets.SOL!.cancels).toBe(1);
    expect(rows.map((r) => r.kind)).toEqual(rows.map(() => "place"));
    expect(rows.flatMap((r) => r.levels).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    rows.length = 0;
    order.length = 0;
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    expect(rows).toEqual([
      { id: expect.any(Number), gridId: id, kind: "place", signature: expect.any(String), status: "confirmed", levels: [10], fast: true, computeUnits: 200_000, microLamports: 1_000, slot: chain.slot(), error: null, sentAt: expect.any(Number), settledAt: expect.any(Number) },
    ]);
    const sig = rows[0]!.signature;
    expect(order).toEqual([`row:${sig}`, `wire:${sig}`, `settled:${sig}`]);
    mgr.close();
  });

  it("a failed place is recorded with its error; one whose status could not be read as unknown; a failed simulation not at all", async () => {
    const store = new MemoryStore();
    const rows = recording(store, []);
    const { chain, mgr } = await setup({ store });
    await mgr.start(cfg("SOL"));
    await flush();
    rows.length = 0;
    chain.result = (_s, kind) => (kind === "place" ? { error: "custom program error: 0x1771" } : "ok");
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    expect(rows.map((r) => [r.kind, r.levels, r.status, r.error])).toEqual([["place", [10], "failed", "custom program error: 0x1771"]]);
    rows.length = 0;
    chain.result = (_s, kind) => (kind === "place" ? { error: "could not read the transaction's status before the timeout", mayLand: true } : "ok");
    mgr.routeFill("SOL", chain.fill("SOL", T(98), "s2:0"));
    await flush();
    expect(rows.map((r) => [r.levels, r.status, r.error])).toEqual([[[9], "unknown", "could not read the transaction's status before the timeout"]]);
    rows.length = 0;
    const wired = chain.wire.length;
    chain.result = (_s, kind) => (kind === "place" ? "sim" : "ok");
    mgr.routeFill("SOL", chain.fill("SOL", T(97), "s3:0"));
    await flush();
    expect(chain.markets.SOL!.logs.join("\n")).toMatch(/simulation failed/);
    expect(rows).toEqual([]);
    expect(chain.wire).toHaveLength(wired);
    mgr.close();
  });

  it("a place whose row cannot be written sends nothing, and SOL's failing record never stops BTC's place", async () => {
    const store = new MemoryStore();
    const { chain, mgr } = await setup({ store });
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    await mgr.start(cfg("BTC"));
    await flush();
    const sent = store.orderTxSent.bind(store);
    store.orderTxSent = async (row) => {
      if (row.gridId === sol.id) throw new Error("database down");
      return sent(row);
    };
    const wired = chain.wire.length;
    chain.markets.SOL!.placed = [];
    chain.markets.BTC!.placed = [];
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    mgr.routeFill("BTC", chain.fill("BTC", T(99), "b1:0"));
    await flush();
    expect(chain.markets.SOL!.placed).toEqual([]);
    expect(chain.markets.SOL!.logs.join("\n")).toMatch(/place sell 0\.49 @ [\d.]+ failed: not sent: could not record the transaction: database down/);
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["sell@10"]);
    expect(chain.wire.slice(wired).every((s) => s.includes("BTC"))).toBe(true);
    mgr.close();
  });
});

describe("transactions left open at startup", () => {
  /** SOL and BTC running, then the process gone; `open` rows written for SOL's grid as a dying process would have. */
  async function stopped() {
    const first = await setup();
    const sol = (await first.mgr.start(cfg("SOL"))) as { id: number };
    const btc = (await first.mgr.start(cfg("BTC"))) as { id: number };
    await flush();
    first.mgr.close();
    const { chain, store } = first;
    const leave = (signature: string, ageMs: number) => store.orderTxSent({ gridId: sol.id, kind: "place", signature, levels: [10], fast: true, computeUnits: 1, microLamports: 1, sentAt: Date.now() - ageMs });
    return { chain, store, sol, btc, leave, accountId: first.accountId };
  }

  it("at startup a transaction left as 'sent' is looked up: confirmed raises the grid's tx slot before the first check", async () => {
    const { chain, store, leave, accountId } = await stopped();
    await leave("landed", 5_000);
    const second = await setup({ chain, store });
    const asked: string[][] = [];
    const slot = chain.slot() + 500;
    await second.mgr.settleOpenTxs(async (sigs) => (asked.push(sigs), sigs.map(() => ({ state: "confirmed", slot }))));
    expect(asked).toEqual([["landed"]]);
    expect(await store.openOrderTxs(accountId)).toEqual([]);
    chain.markets.SOL!.minSlots = [];
    chain.markets.BTC!.minSlots = [];
    await second.mgr.resumeAll();
    // SOL's first check reads no older than its transaction; BTC's is not raised by SOL's
    expect(chain.markets.SOL!.minSlots[0]).toBe(slot);
    expect(chain.markets.BTC!.minSlots[0]).toBeLessThan(slot);
    second.mgr.close();
  });

  it("not found and older than its blockhash's life: settled failed; a lookup failure settles nothing", async () => {
    const { chain, store, leave, accountId } = await stopped();
    await leave("old", 200_000);
    const second = await setup({ chain, store });
    await second.mgr.settleOpenTxs(async () => {
      throw new Error("rpc down");
    });
    expect((await store.openOrderTxs(accountId)).map((r) => [r.signature, r.status])).toEqual([["old", "sent"]]);
    const settled: unknown[] = [];
    const orig = store.orderTxSettled.bind(store);
    store.orderTxSettled = async (sig, r) => void (settled.push([sig, r.status, r.error]), await orig(sig, r));
    await second.mgr.settleOpenTxs(async (sigs) => sigs.map(() => null));
    expect(settled).toEqual([["old", "failed", "expired before landing (found at startup)"]]);
    expect(await store.openOrderTxs(accountId)).toEqual([]);
    await second.mgr.resumeAll();
    expect(second.mgr.live().map((g) => g.state.status)).toEqual(["running", "running"]);
    second.mgr.close();
  });

  /** SOL left with a young transaction the lookup does not find; a new process (markets SOL, BTC, ETH) looks it up. */
  async function waiting() {
    const left = await stopped();
    await left.leave("young", 10_000);
    const second = await setup({ chain: left.chain, store: left.store, markets: () => [SOL, BTC, ETH] });
    await second.mgr.settleOpenTxs(async (sigs) => sigs.map(() => null));
    const reads = { SOL: left.chain.markets.SOL!.bookReads, BTC: left.chain.markets.BTC!.bookReads };
    return { ...left, second, reads };
  }
  /** The 2 s wait of the waiting grid (and any feed's early check due then). */
  const fireWait = (second: Awaited<ReturnType<typeof setup>>) => second.timers.fire(2_000);

  it("not found and young: stays unknown; its grid resumes 2 s later off the queue while the others run at once", async () => {
    const { chain, store, accountId, sol, second, reads } = await waiting();
    expect((await store.openOrderTxs(accountId)).map((r) => [r.signature, r.status])).toEqual([["young", "unknown"]]);
    // resumeAll is done before the wait is over
    await second.mgr.resumeAll();
    expect(chain.markets.SOL!.bookReads).toBe(reads.SOL);
    expect(chain.markets.BTC!.bookReads).toBe(reads.BTC + 1);
    expect(second.stream.current.map((m) => m.symbol)).toEqual(["BTC"]);
    // SOL is listed and holds its market meanwhile
    expect(second.mgr.live().map((g) => [g.id, g.state.config.symbol, g.state.status])).toEqual(expect.arrayContaining([[sol.id, "SOL", "running"]]));
    expect(await second.mgr.start(cfg("SOL"))).toEqual({ error: "a grid is already running on SOL; stop it first" });
    // BTC has its feed: a fill on it places its counter order
    chain.markets.BTC!.placed = [];
    second.mgr.routeFill("BTC", chain.fill("BTC", T(99), "b1:0"));
    await flush();
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["sell@10"]);
    expect(await second.mgr.start(cfg("ETH"))).toEqual({ ok: true, id: expect.any(Number) });
    expect(second.stream.current.map((m) => m.symbol).sort()).toEqual(["BTC", "ETH"]);
    fireWait(second);
    await flush();
    expect(chain.markets.SOL!.bookReads).toBe(reads.SOL + 1);
    expect(second.stream.current.map((m) => m.symbol).sort()).toEqual(["BTC", "ETH", "SOL"]);
    expect(second.mgr.live().map((g) => [g.state.config.symbol, g.state.status])).toEqual([["SOL", "running"], ["BTC", "running"], ["ETH", "running"]]);
    second.mgr.close();
  });

  it("while a grid waits to resume, Stop and Close position answer that it is still starting; once resumed, Stop stops it", async () => {
    const { chain, sol, second, reads } = await waiting();
    await second.mgr.resumeAll();
    const refusal = { status: 409, error: "the grid is still starting up; try again in a moment" };
    // listed as resuming while it waits, with no note once resumed
    expect(second.mgr.live().map((g) => [g.state.config.symbol, g.note])).toEqual([["SOL", "resuming"], ["BTC", undefined]]);
    expect(await second.mgr.stop(sol.id, {})).toEqual(refusal);
    expect(await second.mgr.closePosition("SOL")).toEqual(refusal);
    expect(chain.markets.SOL!.cancels).toBe(1);
    fireWait(second);
    await flush();
    expect(second.mgr.live().find((g) => g.id === sol.id)).not.toHaveProperty("note");
    expect(await second.mgr.stop(sol.id, {})).toEqual({ ok: true });
    expect(chain.markets.SOL!.bookReads).toBe(reads.SOL + 2);
    expect(chain.markets.SOL!.cancels).toBe(2);
    await flush();
    expect(second.mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    expect(second.stream.current.map((m) => m.symbol)).toEqual(["BTC"]);
    second.mgr.close();
  });

  it("a waiting grid whose delayed resume fails logs it against that grid and nothing else", async () => {
    const { chain, second } = await waiting();
    await second.mgr.resumeAll();
    chain.broken.add("SOL");
    fireWait(second);
    await flush();
    expect(chain.markets.SOL!.logs.join("\n")).toMatch(/SOL chain is broken/);
    expect(chain.markets.BTC!.logs.join("\n")).not.toMatch(/broken/);
    chain.markets.BTC!.placed = [];
    second.mgr.routeFill("BTC", chain.fill("BTC", T(99), "b1:0"));
    await flush();
    expect(placesOf(chain.markets.BTC!.placed)).toEqual(["sell@10"]);
    second.mgr.close();
  });

  it("a grid that will resume late is listed as waiting before the others' resume is awaited", async () => {
    const { sol, btc, second } = await waiting();
    const resumed = second.mgr.resumeAll();
    let done = false;
    void resumed.then(() => (done = true));
    // at every step of the resume, a listed BTC means SOL is listed too (never in the list with no state and not waiting)
    const seen: string[] = [];
    for (let i = 0; i < 500 && !done; i++) {
      const ids = second.mgr.live().map((g) => g.id);
      seen.push(ids.includes(btc.id) && !ids.includes(sol.id) ? "BTC alone" : "ok");
      await Promise.resolve();
    }
    await resumed;
    expect(seen).not.toContain("BTC alone");
    expect(second.mgr.live().map((g) => g.id)).toEqual([sol.id, btc.id]);
    second.mgr.close();
  });

  /** SOL's stored row is one its engine cannot read at startup (BTC's is fine); `getGrid` is the store's later read of it. */
  async function failedResume(getGrid?: (id: number) => Promise<StoredGrid | null>) {
    const left = await stopped();
    const { store, sol } = left;
    const load = store.loadGrids.bind(store);
    store.loadGrids = async (...a) => (await load(...a)).map((r) => (r.id === sol.id ? { ...r, state: { ...r.state, fills: 5 as unknown as GridState["fills"] } } : r));
    if (getGrid) store.getGrid = getGrid;
    const second = await setup({ chain: left.chain, store });
    await second.mgr.resumeAll();
    return { ...left, second };
  }

  it("a grid whose resume failed is listed with its stored state and no P&L, off the stream, holding its market and its budget", async () => {
    const { sol, btc, second, chain } = await failedResume();
    const views = second.mgr.live();
    expect(views.map((g) => [g.id, g.state.status, g.resumeFailed, g.pnl, g.margin])).toEqual([[sol.id, "running", true, null, null], [btc.id, "running", false, expect.anything(), expect.anything()]]);
    expect(views.map((g) => g.note)).toEqual(["resume-failed", undefined]);
    expect(second.stream.current.map((m) => m.symbol)).toEqual(["BTC"]);
    expect(await second.mgr.start(cfg("SOL"))).toEqual({ error: "a grid is already running on SOL; stop it first" });
    expect(second.mgr.allocated()).toBeCloseTo(2 * allocatedUsd(views[1]!.state), 6);
    expect(chain.markets.SOL!.logs.join("\n")).toMatch(/could not be loaded/);
    second.mgr.close();
  });

  it("Stop on a failed resume reads the row again and resumes it: it then stops", async () => {
    const { sol, second, chain } = await failedResume();
    const cancels = chain.markets.SOL!.cancels;
    expect(await second.mgr.stop(sol.id, {})).toEqual({ ok: true });
    expect(chain.markets.SOL!.cancels).toBe(cancels + 1);
    await flush();
    expect(second.mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    expect((await second.store.getGrid(sol.id))!.state.status).toBe("stopped");
    second.mgr.close();
  });

  it("a resume that fails for good: Stop refuses with its own answer; Close position cancels and closes through the engine, stops the row and frees the market", async () => {
    const { sol, second, chain, store } = await failedResume(async () => {
      throw new Error("connection terminated");
    });
    const cancels = chain.markets.SOL!.cancels;
    expect(await second.mgr.stop(sol.id, { close: true })).toEqual({ status: 409, error: `grid #${sol.id} could not be loaded (see the log); Close position cancels its orders and closes the position` });
    expect(chain.markets.SOL!.cancels).toBe(cancels);
    expect(second.mgr.live().find((g) => g.id === sol.id)?.resumeFailed).toBe(true);
    // someone else's trade moves SOL's position (a fresh account read sees it)
    chain.move("SOL", 98);
    const closed = await second.mgr.closePosition("SOL");
    expect(closed).toMatchObject({ side: "sell" });
    expect(chain.markets.SOL!.cancels).toBe(cancels + 1);
    expect(chain.markets.SOL!.position).toBe(0);
    store.getGrid = MemoryStore.prototype.getGrid.bind(store);
    const row = (await store.getGrid(sol.id))!;
    expect([row.state.status, row.state.stoppedBy, row.stoppedAt]).toEqual(["stopped", "user", expect.any(Number)]);
    expect(second.mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    expect(await second.mgr.start(cfg("SOL"))).toEqual({ ok: true, id: expect.any(Number) });
    second.mgr.close();
  });

  it("Close position on a failed resume with no position cancels its orders and stops the row", async () => {
    const { sol, second, chain, store } = await failedResume(async () => {
      throw new Error("connection terminated");
    });
    const cancels = chain.markets.SOL!.cancels;
    expect(await second.mgr.closePosition("SOL")).toEqual({ nothing: "no position to close; the grid's orders were cancelled" });
    expect(chain.markets.SOL!.cancels).toBe(cancels + 1);
    store.getGrid = MemoryStore.prototype.getGrid.bind(store);
    expect((await store.getGrid(sol.id))!.state.status).toBe("stopped");
    expect(second.mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    second.mgr.close();
  });

  it("while Close position runs on a failed resume, Stop answers that it is still starting and retries nothing behind it", async () => {
    let reads = 0;
    const { sol, second, chain } = await failedResume(async () => {
      reads++;
      throw new Error("connection terminated");
    });
    chain.move("SOL", 98);
    const closing = second.mgr.closePosition("SOL");
    expect(await second.mgr.stop(sol.id, {})).toEqual({ status: 409, error: "the grid is still starting up; try again in a moment" });
    expect(await second.mgr.closePosition("SOL")).toEqual({ status: 409, error: "the grid is still starting up; try again in a moment" });
    expect(await closing).toMatchObject({ side: "sell" });
    expect(reads).toBe(0);
    expect(chain.markets.SOL!.position).toBe(0);
    expect(second.mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    second.mgr.close();
  });

  it("one grid whose P&L cannot be computed is listed with none, its error stored once; the other grids are unaffected", async () => {
    const { mgr, store, chain } = await setup();
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    await mgr.start(cfg("BTC"));
    const btcBefore = mgr.live()[1];
    const engine = (mgr as unknown as { grids: { id: number; engine: { grid: unknown } }[] }).grids.find((g) => g.id === sol.id)!.engine;
    engine.grid = { ...(engine.grid as object), resting: { 1: null } };
    const views = mgr.live();
    mgr.live();
    await flush();
    expect(views.map((g) => [g.state.config.symbol, g.pnl === null, g.margin === null])).toEqual([["SOL", true, true], ["BTC", false, btcBefore!.margin === null]]);
    // the page keeps its running panel (and Stop) for it, with a note instead of "resuming"
    expect(views.map((g) => g.note)).toEqual(["view-error", undefined]);
    expect(views[1]).toEqual(btcBefore);
    const errors = (await store.events(sol.id, { limit: 100 })).filter((e) => e.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/could not compute the grid's P&L or margin/);
    expect(chain.markets.BTC!.logs.join("\n")).not.toMatch(/could not compute/);
    mgr.close();
  });

  it("seen but not confirmed is left unknown, however old", async () => {
    const { store, leave, chain, accountId } = await stopped();
    await leave("seen", 200_000);
    const second = await setup({ chain, store });
    await second.mgr.settleOpenTxs(async (sigs) => sigs.map(() => ({ state: "pending" })));
    expect((await store.openOrderTxs(accountId)).map((r) => [r.signature, r.status])).toEqual([["seen", "unknown"]]);
    second.mgr.close();
  });
});
