import { describe, expect, it } from "vitest";
import type { GridConfig, PlaceAction } from "../src/grid.js";
import type { GridManager } from "../src/manager.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import type { OrderTxRow, StoredGrid } from "../src/store/store.js";
import { gridMargin } from "../src/margin.js";
import { CFG, T } from "./fakeExchange.js";
import { buildGrid, gridPnl, type GridState } from "../src/grid.js";
import { Alerts } from "../src/alerts.js";
import { guard } from "../src/margin.js";
import { BTC, ETH, SOL, fakeChain, flush, setup } from "./fakeChain.js";
import type { PerpMarket } from "../src/phoenix/types.js";

const cfg = (symbol: string, over: Partial<GridConfig> = {}): GridConfig => ({ ...CFG, symbol, ...over });
const placesOf = (p: PlaceAction[]) => p.map((a) => `${a.side}@${a.level}`);
const grid = (mgr: GridManager, symbol: string) => mgr.live().find((g) => g.state.config.symbol === symbol);
/** Runs the one feed's periodic check: its first (at offset 0), or the next one (300 s after). */
const periodic = (timers: { live(): { ms: number }[]; fire(ms: number): void }) => timers.fire(timers.live().some((t) => t.ms === 300_000) ? 300_000 : 0);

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

  it("a halt on SOL leaves BTC running, its feed and its stream filter in place; SOL's market stays followed for its price only", async () => {
    const { chain, stream, timers, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    chain.move("SOL", 7);
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(grid(mgr, "BTC")!.state.status).toBe("running");
    // SOL's market stays on the stream for its price, with no feed: BTC's periodic check and nothing of SOL's
    expect(stream.sets.at(-1)).toEqual(["BTC", "SOL"]);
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

  describe("fills a book check finds while the stream is live", () => {
    const MISSED = /^missed-while-live: /;
    const SKIPPED = "book check: 1 fill came in a transaction that touched more than one market; the stream leaves those to the book check";
    /** SOL and BTC running, the stream live, the start's early checks done; then a SOL fill the stream never reported. */
    const unreported = async () => {
      const s = await setup();
      await s.mgr.start(cfg("SOL"));
      await s.mgr.start(cfg("BTC"));
      s.mgr.setStreamStatus("live");
      s.timers.fire(2_000);
      await flush();
      s.chain.fill("SOL", T(99), "unreported:0");
      return s;
    };

    it("after an ambiguous transaction on SOL: no missed-while-live alert, a check event instead, the fill recorded as found by the book check", async () => {
      const { alerts, printed, timers, mgr } = await unreported();
      mgr.ambiguous(["SOL", "BTC"]);
      timers.fire(2_000);
      await flush();
      expect(grid(mgr, "SOL")!.state.e).toBe(9);
      expect(grid(mgr, "SOL")!.state.fills.at(-1)).toMatchObject({ via: "book", side: "buy" });
      expect(alerts.filter((a) => MISSED.test(a))).toEqual([]);
      expect(printed.filter((l) => l.includes(SKIPPED))).toHaveLength(1);
      expect(printed.find((l) => l.includes(SKIPPED))).toContain("[check] SOL #");
      mgr.close();
    });

    it("with no ambiguous transaction since the grid's last look: the alert is raised as before", async () => {
      const { alerts, printed, mgr } = await unreported();
      mgr.connected();
      await flush();
      expect(grid(mgr, "SOL")!.state.e).toBe(9);
      expect(alerts.filter((a) => MISSED.test(a))).toEqual([expect.stringContaining("found 1 fill on SOL the fill stream did not report")]);
      // the delay is the configured book check interval (300 s here)
      expect(alerts.find((a) => MISSED.test(a))).toMatch(/the grid stays correct through book checks \(up to 5 min late\)\.$/);
      expect(printed.filter((l) => l.includes(SKIPPED))).toEqual([]);
      mgr.close();
    });

    it("an ambiguous transaction before the grid's previous look does not quiet the alert for a fill found at the next", async () => {
      const s = await setup();
      await s.mgr.start(cfg("SOL"));
      s.mgr.setStreamStatus("live");
      s.timers.fire(2_000);
      await flush();
      s.chain.engineNow += 1_000;
      s.mgr.ambiguous(["SOL"]);
      // its early check finds nothing: that is the grid's previous look, a second later
      s.chain.engineNow += 1_000;
      s.timers.fire(2_000);
      await flush();
      expect(grid(s.mgr, "SOL")!.state.e).toBe(10);
      s.chain.fill("SOL", T(99), "later:0");
      s.chain.engineNow += 60_000;
      s.mgr.connected();
      await flush();
      expect(grid(s.mgr, "SOL")!.state.e).toBe(9);
      expect(s.alerts.filter((a) => MISSED.test(a))).toEqual([expect.stringContaining("found 1 fill on SOL the fill stream did not report")]);
      expect(s.printed.filter((l) => l.includes(SKIPPED))).toEqual([]);
      s.mgr.close();
    });

    it("an ambiguous transaction on BTC does not quiet the alert for SOL", async () => {
      const { alerts, printed, mgr } = await unreported();
      mgr.ambiguous(["BTC"]);
      mgr.connected();
      await flush();
      expect(alerts.filter((a) => MISSED.test(a))).toEqual([expect.stringContaining("on SOL")]);
      expect(printed.filter((l) => l.includes("came in a transaction that touched more than one market"))).toEqual([]);
      mgr.close();
    });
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

  it("a halted grid on the stream: a trade beyond its stop closes its part and drops it, its market leaves the stream; the other market's grid is untouched", async () => {
    const { chain, stream, mgr, alerts, store } = await setup();
    await mgr.start(cfg("SOL", { stopBelow: 88 }));
    await mgr.start(cfg("BTC"));
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    // Phoenix cancels SOL's orders: it halts on the empty book and keeps following its price
    chain.markets.SOL!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(stream.current.map((m) => m.symbol).sort()).toEqual(["BTC", "SOL"]);
    const btc = JSON.stringify(await store.getGrid(grid(mgr, "BTC")!.id));
    const btcPlaced = chain.markets.BTC!.placed.length;
    const solId = grid(mgr, "SOL")!.id;
    chain.markets.SOL!.price = T(87);
    mgr.routeTrades("SOL", [{ signature: "down", slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(87), ours: false }]);
    await flush();
    expect(chain.markets.SOL!.position).toBe(0);
    expect((await store.getGrid(solId))!.state).toMatchObject({ status: "stopped", stoppedBy: "stop-below" });
    expect(mgr.live().map((g) => g.state.config.symbol)).toEqual(["BTC"]);
    expect(stream.current.map((m) => m.symbol)).toEqual(["BTC"]);
    expect(alerts.filter((a) => a.startsWith("stop-triggered"))).toEqual(["stop-triggered: Stop price reached: SOL traded at 87. The halted grid's position was closed: 0.49 SOL at market."]);
    expect(JSON.stringify(await store.getGrid(grid(mgr, "BTC")!.id))).toBe(btc);
    expect(chain.markets.BTC!.placed).toHaveLength(btcPlaced);
    mgr.close();
  });

  it("a halted grid with a stop price keeps a periodic check: with no trade from the stream, the book's mid beyond the stop closes its part", async () => {
    const { chain, timers, mgr, alerts, store } = await setup();
    await mgr.start(cfg("SOL", { stopBelow: 88 }));
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    chain.markets.SOL!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    const solId = grid(mgr, "SOL")!.id;
    // the stream is down: no trade comes. The periodic check reads the book's mid
    chain.markets.SOL!.price = T(90);
    periodic(timers);
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(chain.markets.SOL!.position).toBe(49);
    chain.markets.SOL!.price = T(87);
    periodic(timers);
    await flush();
    expect(chain.markets.SOL!.position).toBe(0);
    expect((await store.getGrid(solId))!.state).toMatchObject({ status: "stopped", stoppedBy: "stop-below" });
    expect(alerts.filter((a) => a.startsWith("stop-triggered"))).toEqual(["stop-triggered: Stop price reached: SOL traded at 87. The halted grid's position was closed: 0.49 SOL at market."]);
    mgr.close();
  });

  it("a halted grid's periodic check closes nothing when the position changed by hand while it was halted", async () => {
    const { chain, timers, mgr, alerts } = await setup();
    await mgr.start(cfg("SOL", { stopBelow: 88 }));
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    chain.markets.SOL!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    chain.markets.SOL!.position += 1000;
    chain.markets.SOL!.price = T(87);
    periodic(timers);
    await flush();
    periodic(timers);
    await flush();
    expect(chain.markets.SOL!.position).toBe(1049);
    expect(grid(mgr, "SOL")!.state).toMatchObject({ status: "halted", haltKind: "position" });
    expect(alerts.filter((a) => a.startsWith("stop-triggered"))).toHaveLength(1);
    // now a position halt: its stop can only post a note, so it keeps no periodic check
    expect(timers.live().filter((t) => t.ms === 300_000 || t.ms === 0)).toEqual([]);
    mgr.close();
  });

  it("a position halt with stop prices keeps no feed or periodic check (its stop cannot close)", async () => {
    const { chain, timers, mgr, stream } = await setup();
    await mgr.start(cfg("SOL", { stopBelow: 88 }));
    chain.move("SOL", 7);
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state).toMatchObject({ status: "halted", haltKind: "position" });
    expect(timers.live().filter((t) => t.ms === 300_000 || t.ms === 0)).toEqual([]);
    expect(stream.sets.at(-1)).toEqual(["SOL"]);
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
    expect(r).toEqual({ error: expect.stringMatching(/^the budget \$1000\.00 is more than the vault has free: .* \$1000\.00 is set aside for your grids, \$500\.00 is free/) });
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

  /**
   * SOL left with a young transaction the lookup does not find (sent 149 s ago: it can land for one more second, so
   * its grid waits the 2 s floor); a new process (markets SOL, BTC, ETH) looks it up.
   */
  async function waiting() {
    const left = await stopped();
    await left.leave("young", 149_000);
    const second = await setup({ chain: left.chain, store: left.store, markets: () => [SOL, BTC, ETH] });
    await second.mgr.settleOpenTxs(async (sigs) => sigs.map(() => null));
    const reads = { SOL: left.chain.markets.SOL!.bookReads, BTC: left.chain.markets.BTC!.bookReads };
    return { ...left, second, reads };
  }
  /** The 2 s wait of the waiting grid (and any feed's early check due then). */
  const fireWait = (second: Awaited<ReturnType<typeof setup>>) => second.timers.fire(2_000);

  it("a grid whose unknown transaction was sent 10 s ago resumes once it can no longer land, 140 s after startup, not 2 s", async () => {
    const left = await stopped();
    await left.leave("young", 10_000);
    const second = await setup({ chain: left.chain, store: left.store });
    await second.mgr.settleOpenTxs(async (sigs) => sigs.map(() => null));
    expect(second.printed.find((l) => l.includes("looked up"))).toMatch(/1 grid with one still unknown: checked once it can no longer land, in 140 s/);
    const reads = left.chain.markets.SOL!.bookReads;
    await second.mgr.resumeAll();
    second.timers.fire(2_000);
    await flush();
    expect(left.chain.markets.SOL!.bookReads).toBe(reads);
    expect(second.mgr.live().find((g) => g.state.config.symbol === "SOL")!.note).toBe("resuming");
    second.timers.fire(140_000);
    await flush();
    expect(left.chain.markets.SOL!.bookReads).toBe(reads + 1);
    expect(second.mgr.live().find((g) => g.state.config.symbol === "SOL")!.note).toBeUndefined();
    second.mgr.close();
  });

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
    // BTC's budget now holds what its fill made at the price: ETH's budget fits under what is left
    expect(await second.mgr.start(cfg("ETH", { marginBudgetUsd: 900 }))).toEqual({ ok: true, id: expect.any(Number) });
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
    // the failed one at its own empty level's price, BTC at its mark: both still hold their whole budget
    const sol0 = views[0]!.state;
    expect(second.mgr.allocated()).toBeCloseTo(gridMargin(sol0, sol0.levelTicks[sol0.e]!, 1000).budgetLeftUsd + gridMargin(views[1]!.state, views[1]!.markTicks!, 1000).budgetLeftUsd, 6);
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

describe("the account watch", () => {
  const H = 3_600_000;
  /** A clock the watch reads; tests move it. */
  const clock = () => {
    const c = { t: 1_700_000_000_000 + 10 * H, now: () => c.t };
    return c;
  };
  /** Alerts as the page gets them, from the manager's views and its guard. */
  const listed = (mgr: GridManager) =>
    new Alerts(new MemoryStore(), 1, () => undefined).list({
      grids: mgr.live().map((g) => ({ id: g.id, symbol: g.state.config.symbol, status: g.state.status, haltReason: g.state.haltReason, marginLowHalt: g.marginLowHalt === true })),
      guard: mgr.guardAlerts(),
      stream: "live",
      streamSince: 0,
      now: 0,
      bookCheckSeconds: 300,
    });

  it("free does not move when the grid trades or the price moves (Phoenix realising at average cost, the grid at the spread); equity is Phoenix's own", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL")); // budget $1,000 of $3,000
    const x = chain.markets.SOL!;
    let n = 0;
    /** The price moves to `usd` (a stranger's trade there), then the account is read again. */
    const at = async (usd: number) => {
      x.price = T(usd);
      mgr.routeTrades("SOL", [{ signature: `p${++n}`, slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(usd), ours: false }]);
      chain.now += 2_000;
      mgr.connected();
      await flush();
      const { margin, read } = mgr.accountTotals();
      expect(read).toBe(true);
      expect(margin.equityUsd).toBeCloseTo(chain.equity(), 6);
      return margin;
    };
    const fill = async (usd: number) => {
      mgr.routeFill("SOL", chain.fill("SOL", T(usd), `f${++n}:0`));
      await flush();
    };
    const free0 = (await at(100)).freeUsd;
    expect(free0).toBeCloseTo(2000, 6);
    // a round trip: bought at 99, sold at 100
    await fill(99);
    expect((await at(99.5)).freeUsd).toBeCloseTo(free0, 6);
    await fill(100);
    expect((await at(100)).freeUsd).toBeCloseTo(free0, 6);
    // ten buys down to 90 (an average of 94.5), the price at 88
    for (const p of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) await fill(p);
    const low = await at(88);
    expect(low.freeUsd).toBeCloseTo(free0, 6);
    expect(x.virtualQuote).toBeCloseTo(-0.49 * 945, 6);
    // two sells at 91 and 92: Phoenix realises (91 − 94.5) × 0.49 and (92 − 94.5) × 0.49 into the collateral, the
    // grid books two $0.49 spreads; the grid's floating differs from Phoenix's unrealised, the totals do not
    const collateral = chain.collateral;
    await fill(91);
    await fill(92);
    expect(chain.collateral).toBeCloseTo(collateral + 0.49 * (91 - 94.5) + 0.49 * (92 - 94.5), 6);
    for (const p of [95, 80, 104]) expect((await at(p)).freeUsd).toBeCloseTo(free0, 6);
    mgr.close();
  });

  it("a halted grid keeps its budget set aside: free is the same before and after the halt, and a Start asking for more is refused", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL")); // $1,000 of $3,000
    let n = 0;
    for (const p of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) mgr.routeFill("SOL", chain.fill("SOL", T(p), `h${++n}:0`));
    await flush();
    chain.now += 2_000;
    mgr.connected();
    await flush();
    const before = mgr.accountTotals().margin;
    expect(before.freeUsd).toBeCloseTo(2000, 6);
    // Phoenix cancels the grid's orders: it halts on an empty book, its 4.9 SOL kept
    chain.markets.SOL!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.live()[0]!.state.status).toBe("halted");
    const after = mgr.accountTotals().margin;
    expect(after.equityUsd).toBeCloseTo(before.equityUsd, 6);
    expect(after.allocatedUsd).toBeCloseTo(before.allocatedUsd, 6);
    expect(after.freeUsd).toBeCloseTo(2000, 6);
    expect(await mgr.start(cfg("BTC", { marginBudgetUsd: 2100 }))).toEqual({ error: expect.stringContaining("$2100.00 is more than the vault has free") });
    expect(await mgr.start(cfg("BTC", { marginBudgetUsd: 2000 }))).toEqual({ ok: true, id: expect.any(Number) });
    mgr.close();
  });

  it("a check that applies fills the account read already saw: no guard run in between sees one without the other, and free ends where it was", async () => {
    const findings: string[] = [];
    const { chain, mgr } = await setup({ extra: { guard: (a, g) => {
      const f = guard(a, g);
      findings.push(...f.map((x) => x.kind));
      return f;
    } } });
    await mgr.start(cfg("SOL")); // $1,000 budget
    chain.collateral = 1001; // $1 free
    chain.now += 2_000;
    mgr.connected();
    await flush();
    const free0 = mgr.accountTotals().margin.freeUsd;
    expect(free0).toBeCloseTo(1, 6);
    // the price is stale at 85 (a trade the grid saw), and ten buys fill without the stream reporting them
    mgr.routeTrades("SOL", [{ signature: "stale", slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(85), ours: false }]);
    await flush();
    for (const p of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) chain.fill("SOL", T(p), `m${p}:0`);
    // read alone: equity would show the fills at 85 (−$46.55) while the grid's budget left does not, $45.55 short
    findings.length = 0;
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.live()[0]!.state.e).toBe(0); // the check applied all ten
    expect(findings).not.toContain("over-allocated");
    expect(mgr.guardAlerts()).toEqual([]);
    expect(mgr.accountTotals().margin.freeUsd).toBeCloseTo(free0, 6);
    mgr.close();
  });

  /** A fake chain whose book reads wait on the gates pushed to `holds[symbol]`, one gate per read. */
  const gated = () => {
    const chain = fakeChain();
    const holds: Record<string, Promise<void>[]> = { SOL: [], BTC: [] };
    const engineDeps = (symbol: string, id: () => number | null, market: () => PerpMarket) => {
      const d = chain.deps(symbol, market, id);
      return {
        ...d,
        readBook: async (sym: string, t: number, minSlot: number) => {
          const gate = holds[symbol]!.shift();
          if (gate) await gate;
          return d.readBook(sym, t, minSlot);
        },
      };
    };
    const gate = (symbol: string) => {
      let open: () => void = () => undefined;
      holds[symbol]!.push(new Promise<void>((r) => (open = r)));
      return () => open();
    };
    return { chain, engineDeps, gate };
  };
  /** A guard that counts its runs and keeps every finding's kind. */
  const counted = () => {
    const c = { runs: 0, kinds: [] as string[] };
    const fn: typeof guard = (a, g) => {
      c.runs++;
      const f = guard(a, g);
      c.kinds.push(...f.map((x) => x.kind));
      return f;
    };
    return { c, fn };
  };

  it("two grids' checks on one shared read: while BTC's is still applying fills the read already holds, SOL's ending runs no guard; one run follows the last", async () => {
    const { chain, engineDeps, gate } = gated();
    const { c, fn } = counted();
    const { mgr } = await setup({ chain, extra: { engineDeps, guard: fn } });
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    chain.collateral = 2001; // $1 free
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.accountTotals().margin.freeUsd).toBeCloseTo(1, 6);
    // BTC's price is stale at 85 and ten of its buys fill unreported: a read alone would make free $45.55 short
    mgr.routeTrades("BTC", [{ signature: "stale", slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(85), ours: false }]);
    await flush();
    for (const p of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) chain.fill("BTC", T(p), `m${p}:0`);
    const release = gate("BTC");
    c.runs = 0;
    c.kinds = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    // SOL's check read the account (BTC's fills in it) and ended; BTC's waits on its book read
    expect(chain.markets.SOL!.bookReads).toBeGreaterThan(0);
    expect(grid(mgr, "BTC")!.state.e).toBe(10);
    expect(c.runs).toBe(0);
    release();
    await flush();
    expect(grid(mgr, "BTC")!.state.e).toBe(0);
    expect(c.runs).toBe(1);
    expect(c.kinds).not.toContain("over-allocated");
    expect(mgr.accountTotals().margin.freeUsd).toBeCloseTo(1, 6);
    mgr.close();
  });

  it("two overlapping checks of one grid: the first to end does not release the guard; the second's end runs it once", async () => {
    const { chain, engineDeps, gate } = gated();
    const { c, fn } = counted();
    const { mgr } = await setup({ chain, extra: { engineDeps, guard: fn } });
    await mgr.start(cfg("SOL"));
    const first = gate("SOL");
    const second = gate("SOL");
    c.runs = 0;
    chain.now += 2_000;
    mgr.connected();
    mgr.connected(); // queued behind the first in the engine
    await flush();
    expect(c.runs).toBe(0);
    first();
    await flush();
    expect(chain.markets.SOL!.bookReads).toBe(1);
    expect(c.runs).toBe(0); // the second is still in flight
    second();
    await flush();
    expect(chain.markets.SOL!.bookReads).toBe(2);
    expect(c.runs).toBe(1);
    mgr.close();
  });

  it("a check that never settles stops holding the guard back after 60 s, logged once", async () => {
    const { chain, engineDeps, gate } = gated();
    const { c, fn } = counted();
    const clk = clock();
    const { mgr, printed } = await setup({ chain, extra: { engineDeps, guard: fn, now: clk.now } });
    await mgr.start(cfg("SOL"));
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "f1:0")); // 0.49 SOL long: its P&L moves with the price
    await flush();
    mgr.connected();
    await flush();
    gate("SOL"); // never opened
    chain.now += 2_000;
    mgr.connected();
    await flush();
    const trade = (usd: number) => mgr.routeTrades("SOL", [{ signature: `t${usd}`, slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(usd), ours: false }]);
    c.runs = 0;
    trade(70); // $14.70 moved, more than 1% of the budget: held back
    expect(c.runs).toBe(0);
    clk.t += 61_000;
    trade(40);
    expect(c.runs).toBe(1);
    trade(10);
    expect(c.runs).toBe(2);
    expect(printed.filter((l) => l.includes("a book check or resume has been in flight for over 60 s"))).toHaveLength(1);
    mgr.close();
  });

  it("a halted grid follows its market's price: equity, budget left and grid-over-budget move with a trade after the halt; its market stays on the stream until it is stopped; a fill to it places nothing", async () => {
    const { chain, mgr, stream } = await setup();
    const sol = (await mgr.start(cfg("SOL", { marginBudgetUsd: 100 }))) as { id: number };
    let n = 0;
    for (const p of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) mgr.routeFill("SOL", chain.fill("SOL", T(p), `h${++n}:0`));
    await flush();
    chain.markets.SOL!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(stream.current.map((m) => m.symbol)).toEqual(["SOL"]);
    // the market trades at 70 after the halt
    chain.markets.SOL!.price = T(70);
    mgr.routeTrades("SOL", [{ signature: "after", slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(70), ours: false }]);
    const v = grid(mgr, "SOL")!;
    expect(v.markTicks).toBe(T(70));
    expect(mgr.accountTotals().margin.equityUsd).toBeCloseTo(chain.equity(), 6);
    expect(v.margin!.budgetLeftUsd).toBeCloseTo(100 - 4.9 * 94.5 + 4.9 * 70, 6); // −20.05
    expect(mgr.guardAlerts().map((a) => a.id)).toContain(`grid-over-budget:${sol.id}`);
    // a fill routed to the halted grid is not applied and places nothing
    chain.markets.SOL!.placed = [];
    mgr.routeFill("SOL", { seq: "late:0", side: "buy", priceTicks: T(89), lots: 49, slot: chain.slot() + 1, positionAfterLots: 539 });
    await flush();
    expect(chain.markets.SOL!.placed).toEqual([]);
    expect(grid(mgr, "SOL")!.state.e).toBe(0);
    await mgr.stop(sol.id, {});
    await flush();
    expect(stream.current).toEqual([]);
    mgr.close();
  });

  it("free is the same with a price, halted, and after a restart before any trade (the reviewer's probe)", async () => {
    const { chain, mgr, store } = await setup();
    await mgr.start(cfg("SOL")); // $1,000 of $3,000
    let n = 0;
    for (const p of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 91, 92]) {
      mgr.routeFill("SOL", chain.fill("SOL", T(p), `r${++n}:0`));
      await flush(); // its counter order rests before the next fill
    }
    // Phoenix realised the two sells at the average cost of 94.5
    expect(chain.collateral).toBeCloseTo(3000 + 0.49 * (91 - 94.5) + 0.49 * (92 - 94.5), 6);
    chain.now += 2_000;
    mgr.connected();
    await flush();
    const free = mgr.accountTotals().margin.freeUsd;
    expect(free).toBeCloseTo(2000, 6);
    chain.markets.SOL!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(grid(mgr, "SOL")!.state.status).toBe("halted");
    expect(mgr.accountTotals().margin.freeUsd).toBeCloseTo(free, 6);
    mgr.close();
    const second = await setup({ chain, store });
    await second.mgr.resumeAll();
    chain.now += 2_000;
    await second.account.read(0);
    expect(grid(second.mgr, "SOL")!.markTicks).toBeNull();
    expect(second.mgr.accountTotals()).toMatchObject({ read: true });
    expect(second.mgr.accountTotals().margin.freeUsd).toBeCloseTo(free, 6);
    second.mgr.close();
  });

  it("the guard alerts and stops nothing", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    mgr.connected();
    await flush();
    expect(mgr.guardAlerts()).toEqual([]);
    const cancels = [chain.markets.SOL!.cancels, chain.markets.BTC!.cancels];
    // the vault lost collateral: $2,000 of budgets on $1,500
    chain.collateral = 1500;
    chain.now += 2_000; // past the reader's 1 s cache
    mgr.connected();
    await flush();
    expect(mgr.guardAlerts()).toEqual([expect.objectContaining({ id: "over-allocated", kind: "over-allocated", dismissible: false, message: "Your grids' budgets no longer fit your account: $2000.00 is set aside but the account's equity on Phoenix is about $1500.00 ($500.00 short). Add margin or stop a grid." })]);
    expect(mgr.live().map((g) => g.state.status)).toEqual(["running", "running"]);
    expect([chain.markets.SOL!.cancels, chain.markets.BTC!.cancels]).toEqual(cancels);
    // a fill still gets its counter order
    chain.markets.SOL!.placed = [];
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    expect(placesOf(chain.markets.SOL!.placed)).toEqual(["sell@10"]);
    // margin added back: the alert clears with the next read
    chain.collateral = 3000;
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.guardAlerts()).toEqual([]);
    mgr.close();
  });

  it("all orders gone on both markets with margin low: each grid halts on its own, and the alert says why", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    mgr.connected();
    await flush();
    // each grid: 10 orders of 0.49 a side at $100 → initial 4.9 × 100 ÷ 25 = $19.60; both $39.20, cancel $29.40
    chain.collateral = 30;
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.guardAlerts().map((a) => a.id)).toEqual(["over-allocated", "margin-low"]);
    expect(mgr.guardAlerts()[1]!.message).toBe("Account margin is low: equity is about $30.00 and Phoenix cancels every resting order of the account below about $29.40. Add margin or stop a grid.");
    // Phoenix cancels every order of the account
    chain.markets.SOL!.book = [];
    chain.markets.BTC!.book = [];
    chain.now += 2_000;
    mgr.connected();
    await flush();
    const views = mgr.live();
    expect(views.map((g) => [g.state.config.symbol, g.state.status, g.state.haltKind])).toEqual([["SOL", "halted", "book"], ["BTC", "halted", "book"]]);
    const halts = listed(mgr).filter((a) => a.kind === "halt");
    expect(halts).toHaveLength(2);
    for (const h of halts) expect(h.message.endsWith(" Phoenix cancels an account's orders when its equity falls below its cancel margin.")).toBe(true);
    mgr.close();
  });

  it("orders gone with the margin fine: the halt alert says nothing of Phoenix's cancel", async () => {
    const { chain, mgr } = await setup();
    await mgr.start(cfg("SOL"));
    mgr.connected();
    await flush();
    chain.markets.SOL!.book = [];
    mgr.connected();
    await flush();
    const [halt] = listed(mgr).filter((a) => a.kind === "halt");
    expect(halt!.message).toBe("SOL grid halted: none of our orders are on the book (wrong trader id?). Its orders were cancelled; the position is left open.");
    mgr.close();
  });

  it("a grid loaded already halted on an empty book: its alert says nothing of Phoenix's cancel, whatever the margin now", async () => {
    const store = new MemoryStore();
    await store.upsertMarkets([SOL, BTC, ETH]);
    const accountId = await store.ensureAccount({ vault: "v", trader: "t", signer: "s" });
    const halted = { ...(buildGrid(CFG, SOL, 100.3, 1) as GridState), status: "halted" as const, haltKind: "book" as const, haltReason: "none of our orders are on the book (wrong trader id?)", traderId: 7 };
    await store.createGrid(accountId, halted, { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 });
    const { chain, mgr } = await setup({ store, accountId });
    await mgr.resumeAll();
    await mgr.start(cfg("BTC"));
    mgr.connected(); // BTC gets its price
    await flush();
    chain.collateral = 1; // margin low from here on
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.guardAlerts().map((a) => a.id)).toContain("margin-low");
    const [halt] = listed(mgr).filter((a) => a.kind === "halt");
    expect(halt!.message.endsWith("the position is left open.")).toBe(true);
    mgr.close();
  });

  it("a trade that moves a grid's P&L by more than 1% of its budget runs the guard; a smaller one doesn't", async () => {
    let runs = 0;
    const { chain, mgr } = await setup({ extra: { guard: (a, g) => (runs++, guard(a, g)) } });
    await mgr.start(cfg("SOL"));
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0")); // 0.49 SOL long
    await flush();
    mgr.connected();
    await flush();
    const trade = (usd: number) => mgr.routeTrades("SOL", [{ signature: `t${usd}`, slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(usd), ours: false }]);
    trade(100); // the baseline: the guard last ran at $100
    const after = runs;
    trade(80); // 0.49 × $20 = $9.80, under $10 (1% of $1,000)
    expect(runs).toBe(after);
    trade(79.5); // $10.045 from the baseline
    expect(runs).toBe(after + 1);
    mgr.close();
  });

  it("a throwing guard does not stop a grid's fills, and is logged once", async () => {
    const { chain, mgr, printed } = await setup({ extra: { guard: () => { throw new Error("guard broke"); } } });
    await mgr.start(cfg("SOL"));
    mgr.connected();
    await flush();
    chain.markets.SOL!.placed = [];
    mgr.routeTrades("SOL", [{ signature: "t1", slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(90), ours: false }]);
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    expect(placesOf(chain.markets.SOL!.placed)).toEqual(["sell@10"]);
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.live()[0]!.state.status).toBe("running");
    expect(printed.filter((l) => l.includes("account guard: guard broke"))).toHaveLength(1);
    mgr.close();
  });

  it("funding is stored once per market and hour and summed from the grid's start", async () => {
    const c = clock();
    const start = 1_700_000_000_000; // the fake chain's clock: both grids' startedAt
    const ev = (symbol: string, at: number, paymentUsd: number) => ({ symbol, at, paymentUsd, ratePct: 0.001, positionSize: 1 });
    const history = [ev("SOL", start - H, -9), ev("SOL", start + H, -0.5), ev("SOL", start + 2 * H, 0.25), ev("BTC", start + H, -2), ev("ETH", start + H, -1), ev("DOGE", start + H, -4)];
    const asked: number[] = [];
    const fetchFunding = async (since: number) => (asked.push(since), history.filter((e) => e.at >= since));
    const { mgr, store, accountId } = await setup({ extra: { fetchFunding, now: c.now } });
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    mgr.connected();
    await flush();
    // no rows yet: from the oldest start; the hour before it is stored but not counted
    expect(asked).toEqual([start]);
    expect(await store.fundingSum(accountId, "SOL", 0, null)).toBeCloseTo(-0.25, 9);
    expect(mgr.live().map((g) => [g.state.config.symbol, g.state.fundingUsd])).toEqual([["SOL", -0.25], ["BTC", -2]]);
    // a minute later: from an hour before the newest row; the hours already stored are not stored twice
    history.push(ev("SOL", start + 3 * H, -0.1));
    c.t += 61_000;
    mgr.connected();
    await flush();
    expect(asked).toEqual([start, start + H]);
    expect(await store.fundingSum(accountId, "SOL", start, null)).toBeCloseTo(-0.35, 9);
    expect(mgr.live().map((g) => [g.state.config.symbol, g.state.fundingUsd])).toEqual([["SOL", -0.35], ["BTC", -2]]);
    // only the markets the bot lists are stored (ETH is not in this one's list, DOGE is not even in the store)
    expect(await store.fundingSum(accountId, "ETH", 0, null)).toBe(0);
    expect(await store.fundingSum(accountId, "BTC", start, null)).toBe(-2);
    mgr.close();
  });

  it("funding is fetched at most once a minute across the grids' checks", async () => {
    const c = clock();
    let n = 0;
    const { mgr } = await setup({ extra: { fetchFunding: async () => (n++, []), now: c.now } });
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    mgr.connected();
    await flush();
    mgr.connected();
    await flush();
    expect(n).toBe(1);
    c.t += 59_000;
    mgr.connected();
    await flush();
    expect(n).toBe(1);
    c.t += 2_000;
    mgr.connected();
    await flush();
    expect(n).toBe(2);
    mgr.close();
  });

  it("the first read with no funding rows asks from the oldest live grid's start", async () => {
    const asked: number[] = [];
    const { mgr } = await setup({ extra: { fetchFunding: async (since) => (asked.push(since), []), now: clock().now } });
    await mgr.start(cfg("SOL"));
    await mgr.start(cfg("BTC"));
    const engines = (mgr as unknown as { grids: { symbol: string; engine: { grid: GridState } }[] }).grids;
    const btc = engines.find((g) => g.symbol === "BTC")!.engine;
    btc.grid = { ...btc.grid, startedAt: 1_600_000_000_000 };
    mgr.connected();
    await flush();
    expect(asked).toEqual([1_600_000_000_000]);
    mgr.close();
  });

  it("a funding read that fails leaves each grid's figure as it is and is logged once in 10 minutes", async () => {
    const c = clock();
    let n = 0;
    const { mgr, printed } = await setup({ extra: { fetchFunding: async () => (n++, Promise.reject(new Error("503"))), now: c.now } });
    await mgr.start(cfg("SOL"));
    // a figure from before the rows existed
    const engine = (mgr as unknown as { grids: { engine: { grid: GridState } }[] }).grids[0]!.engine;
    engine.grid = { ...engine.grid, fundingUsd: -3 };
    for (let i = 0; i < 3; i++) {
      mgr.connected();
      await flush();
      c.t += 61_000;
    }
    expect(n).toBe(3);
    expect(mgr.live()[0]!.state.fundingUsd).toBe(-3);
    expect(printed.filter((l) => l.includes("could not read Phoenix's funding history"))).toHaveLength(1);
    mgr.close();
  });

  it("a snapshot is written at each check and at stop", async () => {
    const c = clock();
    const chain = fakeChain();
    // the close's taker fill is read back: 0.49 sold at $100
    const engineDeps = (symbol: string, id: () => number | null, market: () => PerpMarket) => ({ ...chain.deps(symbol, market, id), takerFill: async () => ({ side: "sell" as const, lots: 49, quoteUsd: 49 }) });
    const { mgr, store } = await setup({ chain, extra: { now: c.now, engineDeps } });
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    mgr.connected();
    await flush();
    let snaps = await store.pnlSnapshots(sol.id, { limit: 10 });
    expect(snaps).toEqual([{ at: c.t, markTicks: T(100), pnl: gridPnlOf(mgr, T(100)) }]);
    c.t += 1_000;
    await mgr.stop(sol.id, { close: true });
    await flush();
    snaps = await store.pnlSnapshots(sol.id, { limit: 10 });
    expect(snaps).toHaveLength(2);
    expect(snaps[0]!.at).toBe(c.t);
    expect(snaps[0]!.pnl.positionLots).toBe(0); // after its close
    mgr.close();
  });

  it("no snapshot for a grid with no price: its book showed no mid and no trade priced it", async () => {
    const chain = fakeChain();
    const engineDeps = (symbol: string, id: () => number | null, market: () => PerpMarket) => {
      const d = chain.deps(symbol, market, id);
      return { ...d, readBook: async (s: string, t: number, minSlot: number) => ({ ...(await d.readBook(s, t, minSlot)), midTicks: null }) };
    };
    const { mgr, store } = await setup({ chain, extra: { engineDeps, now: clock().now } });
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    mgr.connected();
    await flush();
    expect(mgr.live()[0]!.markTicks).toBeNull();
    expect(await store.pnlSnapshots(sol.id, { limit: 10 })).toEqual([]);
    mgr.close();
  });
});

const gridPnlOf = (mgr: GridManager, ticks: number) => gridPnl(mgr.live()[0]!.state, ticks);

describe("positions outside the grids", () => {
  /** Phoenix's marks as the fake API gives them; `calls` counts the reads; `fail` makes the next ones throw. */
  const marks = (m: Record<string, number>) => {
    const f = { m: { ...m }, calls: 0, fail: false as boolean, fetch: async () => {
      f.calls++;
      if (f.fail) throw new Error("phoenix down");
      return new Map(Object.entries(f.m));
    } };
    return f;
  };
  const clock = () => {
    const c = { t: 1_700_000_000_000, now: () => c.t };
    return c;
  };
  const ALL = () => [SOL, BTC, ETH];
  /** A 10 ETH long opened at $100 outside any grid (Phoenix's virtual quote −$1,000). */
  const outsideLong = (chain: ReturnType<typeof fakeChain>) => {
    chain.markets.ETH!.price = T(100);
    chain.move("ETH", 1000);
  };

  it("the reviewer's probe: collateral $1,000 and a 10 ETH long $200 under water outside any grid: equity $800, its margin set aside, a $1,000 grid refused with the numbers", async () => {
    const chain = fakeChain();
    chain.collateral = 1000;
    outsideLong(chain);
    const mk = marks({ ETH: 80, SOL: 100.3, BTC: 100.3 });
    const { mgr, account } = await setup({ chain, markets: ALL, extra: { fetchMarks: mk.fetch } });
    await account.read(0);
    await flush();
    const { margin } = mgr.accountTotals();
    expect(margin.equityUsd).toBeCloseTo(800, 6);
    expect(margin.outsideMarginUsd).toBeCloseTo(32, 6);
    expect(margin.allocatedUsd).toBeCloseTo(32, 6);
    expect(margin.freeUsd).toBeCloseTo(768, 6);
    expect(mgr.accountTotals().outside).toEqual([{ symbol: "ETH", lots: 1000, priced: true }]);
    chain.now += 2_000;
    expect(await mgr.start(cfg("SOL", { marginBudgetUsd: 1000 }))).toEqual({ error: "the budget $1000.00 is more than the vault has free: the account's equity on Phoenix is about $800.00, $32.00 is set aside for your grids and for the margin of your other open positions, $768.00 is free. Lower the budget or add margin." });
    expect(chain.markets.SOL!.placed).toEqual([]);
    expect(chain.markets.SOL!.cancels).toBe(0);
    expect(await mgr.start(cfg("SOL", { marginBudgetUsd: 700 }))).toEqual({ ok: true, id: expect.any(Number) });
    mgr.close();
  });

  it("the guard counts the outside position too, in its own words", async () => {
    const chain = fakeChain();
    chain.collateral = 1500;
    outsideLong(chain);
    const mk = marks({ ETH: 80 });
    const clk = clock();
    const { mgr } = await setup({ chain, markets: ALL, extra: { fetchMarks: mk.fetch, now: clk.now } });
    await mgr.start(cfg("SOL", { marginBudgetUsd: 1000 })); // equity 1300, set aside 1032: fits
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(mgr.guardAlerts()).toEqual([]);
    mk.m.ETH = 50; // −$500: equity 1000, set aside 1000 + 20
    chain.now += 2_000;
    clk.t += 31_000;
    mgr.connected();
    await flush();
    await flush();
    expect(mgr.guardAlerts()).toEqual([expect.objectContaining({ id: "over-allocated", message: "Your grids' budgets and your other positions' margin no longer fit your account: $1020.00 is set aside but the account's equity on Phoenix is about $1000.00 ($20.00 short). Add margin, stop a grid or reduce a position." })]);
    mgr.close();
  });

  it("a position kept after Stop is counted the moment its grid is dropped: equity does not change, and free does not jump up by its loss", async () => {
    const chain = fakeChain();
    const mk = marks({});
    const { mgr } = await setup({ chain, extra: { fetchMarks: mk.fetch } });
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    let n = 0;
    for (const p of [99, 98, 97, 96, 95]) mgr.routeFill("SOL", chain.fill("SOL", T(p), `k${++n}:0`));
    await flush();
    chain.markets.SOL!.price = T(90);
    mgr.routeTrades("SOL", [{ signature: "p90", slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(90), ours: false }]);
    chain.now += 2_000;
    mgr.connected();
    await flush();
    const before = mgr.accountTotals().margin;
    expect(mk.calls).toBe(0); // no outside position yet: Phoenix's marks are not read
    mk.m.SOL = 90;
    expect(await mgr.stop(sol.id, {})).toEqual({ ok: true });
    await flush();
    expect(mgr.live()).toEqual([]);
    expect(mk.calls).toBe(1);
    const after = mgr.accountTotals().margin;
    // 2.45 SOL long bought at an average of 97, now 90: −$17.15
    const loss = -2.45 * 7;
    expect(before.equityUsd).toBeCloseTo(3000 + loss, 6);
    expect(after.equityUsd).toBeCloseTo(before.equityUsd, 6);
    expect(after.outsideMarginUsd).toBeCloseTo((2.45 * 90) / 25, 6);
    expect(after.freeUsd).toBeCloseTo(3000 + loss - (2.45 * 90) / 25, 6);
    mgr.close();
  });

  it("an outside position with no mark: equity and free unknown, Start refused with the reason, no over-allocated alert from a number the bot cannot know; a failed read is logged at most once in 10 minutes", async () => {
    const chain = fakeChain();
    chain.collateral = 500;
    outsideLong(chain);
    const mk = marks({ ETH: 80 });
    mk.fail = true;
    const clk = clock();
    const { mgr, account, printed } = await setup({ chain, markets: ALL, extra: { fetchMarks: mk.fetch, now: clk.now } });
    await account.read(0);
    await flush();
    expect(mgr.accountTotals().margin.outsideUnpriced).toEqual(["ETH"]);
    expect(mgr.accountTotals().outside).toEqual([{ symbol: "ETH", lots: 1000, priced: false }]);
    chain.now += 2_000;
    clk.t += 31_000;
    expect(await mgr.start(cfg("SOL", { marginBudgetUsd: 400 }))).toEqual({ error: "cannot value your open ETH position right now (Phoenix's prices could not be read), so the bot cannot tell how much is free; try again in a moment" });
    expect(chain.markets.SOL!.cancels).toBe(0);
    expect(mgr.guardAlerts()).toEqual([]);
    expect(printed.filter((l) => l.includes("could not read Phoenix's mark prices"))).toHaveLength(1);
    // Phoenix answers again: the next read past 30 s prices it
    mk.fail = false;
    clk.t += 31_000;
    chain.now += 2_000;
    await account.read(0);
    await flush();
    expect(mgr.accountTotals().margin.outsideUnpriced).toEqual([]);
    expect(mgr.accountTotals().margin.equityUsd).toBeCloseTo(300, 6);
    mgr.close();
  });

  it("Phoenix's marks are read only while an outside position exists, at most once every 30 s", async () => {
    const chain = fakeChain();
    const mk = marks({ ETH: 100 });
    const clk = clock();
    const { mgr, account } = await setup({ chain, markets: ALL, extra: { fetchMarks: mk.fetch, now: clk.now } });
    await mgr.start(cfg("SOL"));
    for (let i = 0; i < 3; i++) {
      chain.now += 2_000;
      clk.t += 40_000;
      await account.read(0);
      await flush();
    }
    expect(mk.calls).toBe(0);
    outsideLong(chain);
    chain.now += 2_000;
    await account.read(0);
    await flush();
    expect(mk.calls).toBe(1);
    for (let i = 0; i < 3; i++) {
      chain.now += 2_000;
      clk.t += 9_000;
      await account.read(0);
      await flush();
    }
    expect(mk.calls).toBe(1);
    chain.now += 2_000;
    clk.t += 4_000;
    await account.read(0);
    await flush();
    expect(mk.calls).toBe(2);
    mgr.close();
  });

  it("conservation with an outside position: the grid's fills and price moves leave free unchanged; the outside position's move changes free by its P&L change minus its margin change", async () => {
    const chain = fakeChain();
    outsideLong(chain);
    const mk = marks({ ETH: 100 });
    const clk = clock();
    const { mgr } = await setup({ chain, markets: ALL, extra: { fetchMarks: mk.fetch, now: clk.now } });
    await mgr.start(cfg("SOL"));
    const x = chain.markets.SOL!;
    let n = 0;
    const at = async (usd: number) => {
      x.price = T(usd);
      mgr.routeTrades("SOL", [{ signature: `c${++n}`, slot: chain.slot(), takerSide: "sell", lots: 1, priceTicks: T(usd), ours: false }]);
      chain.now += 2_000;
      clk.t += 31_000;
      mgr.connected();
      await flush();
      return mgr.accountTotals().margin;
    };
    const free0 = (await at(100)).freeUsd;
    expect(free0).toBeCloseTo(3000 - 1000 - 40, 6);
    for (const p of [99, 98, 97]) {
      mgr.routeFill("SOL", chain.fill("SOL", T(p), `c${++n}:0`));
      await flush();
    }
    for (const p of [96, 102, 88]) expect((await at(p)).freeUsd).toBeCloseTo(free0, 6);
    mk.m.ETH = 90; // −$100, its margin $40 → $36
    expect((await at(88)).freeUsd - free0).toBeCloseTo(-100 + 4, 6);
    mgr.close();
  });
});
