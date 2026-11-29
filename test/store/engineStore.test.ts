import { describe, expect, it } from "vitest";
import { buildGrid, type GridState } from "../../src/grid.js";
import { engineStore } from "../../src/store/engineStore.js";
import { MemoryStore } from "../../src/store/memoryStore.js";
import { MARKET, perpMarket } from "./store.contract.js";

const sync = { checkedSlot: 1, txSlot: 2, fillSlot: 3, lastLookAt: 4 };
const grid = (startedAt: number): GridState => {
  const g = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 }, MARKET, 100, startedAt);
  if ("error" in g) throw new Error(g.error);
  return { ...g, status: "starting" };
};

async function setup() {
  const store = new MemoryStore();
  await store.upsertMarkets([perpMarket("SOL")]);
  const accountId = await store.ensureAccount({ vault: "v", trader: "t", signer: "s" });
  return { store, accountId };
}

describe("engineStore", () => {
  it("the first save of a grid creates it; later saves of the same grid update it", async () => {
    const { store, accountId } = await setup();
    const es = engineStore(store, accountId);
    expect(es.gridId()).toBeNull();
    const g = grid(1_000);
    await es.save(g, sync);
    const id = es.gridId();
    expect(id).not.toBeNull();
    await es.save({ ...g, status: "running", traderId: 7 }, sync);
    expect(es.gridId()).toBe(id);
    const all = await store.listGrids(accountId, { limit: 10 });
    expect(all).toHaveLength(1);
    expect(all[0]!.state).toMatchObject({ status: "running", traderId: 7 });
    expect(all[0]!.sync).toEqual(sync);
  });

  it("a grid with another start time is a new grid", async () => {
    const { store, accountId } = await setup();
    const es = engineStore(store, accountId);
    const g = grid(1_000);
    await es.save(g, sync);
    await es.save({ ...g, status: "stopped" }, sync);
    const first = es.gridId();
    await es.save(grid(2_000), sync);
    expect(es.gridId()).not.toBe(first);
    expect((await store.listGrids(accountId, { limit: 10 })).map((x) => x.state.status)).toEqual(["starting", "stopped"]);
  });

  it("a failed create leaves no current grid, not even the earlier one, so the next save creates it", async () => {
    const { store, accountId } = await setup();
    const es = engineStore(store, accountId);
    await es.save({ ...grid(500), status: "stopped" }, sync);
    const earlier = es.gridId();
    expect(earlier).not.toBeNull();
    const create = store.createGrid.bind(store);
    store.createGrid = async () => {
      throw new Error("database down");
    };
    await expect(es.save(grid(1_000), sync)).rejects.toThrow("database down");
    // a failed Start's log lines are not written as events of the earlier grid
    expect(es.gridId()).toBeNull();
    store.createGrid = create;
    await es.save(grid(1_000), sync);
    expect(es.gridId()).not.toBe(earlier);
  });

  it("after a failed create, a save of the earlier grid (the engine put it back) updates its row", async () => {
    const { store, accountId } = await setup();
    const es = engineStore(store, accountId);
    const old = { ...grid(500), status: "stopped" as const };
    await es.save(old, sync);
    const earlier = es.gridId();
    const create = store.createGrid.bind(store);
    store.createGrid = async () => {
      throw new Error("database down");
    };
    await expect(es.save(grid(1_000), sync)).rejects.toThrow("database down");
    store.createGrid = create;
    await es.save({ ...old, closed: true }, sync);
    expect(es.gridId()).toBe(earlier);
    const all = await store.listGrids(accountId, { limit: 10 });
    expect(all).toHaveLength(1);
    expect(all[0]!.state.closed).toBe(true);
  });

  it("load returns the newest grid when it is starting, running or halted, and makes it the current one", async () => {
    const { store, accountId } = await setup();
    const es = engineStore(store, accountId);
    expect(await es.load()).toBeNull();
    await es.save({ ...grid(1_000), status: "stopped" }, sync);
    await es.save({ ...grid(2_000), status: "halted", haltReason: "x" }, sync);
    const halted = es.gridId();
    const after = engineStore(store, accountId);
    const loaded = await after.load();
    expect(loaded?.state.status).toBe("halted");
    expect(loaded?.sync).toEqual(sync);
    expect(after.gridId()).toBe(halted);
    await after.save({ ...loaded!.state, status: "stopped" }, sync);
    expect((await store.getGrid(halted!))!.state.status).toBe("stopped");
  });

  it("a halted grid that a newer grid replaced is not loaded again once the newer one stopped", async () => {
    const { store, accountId } = await setup();
    const es = engineStore(store, accountId);
    await es.save({ ...grid(1_000), status: "halted", haltReason: "x" }, sync);
    await es.save({ ...grid(2_000), status: "running" }, sync);
    expect((await engineStore(store, accountId).load())?.state.startedAt).toBe(2_000);
    await es.save({ ...grid(2_000), status: "stopped" }, sync);
    const after = engineStore(store, accountId);
    expect(await after.load()).toBeNull();
    expect(after.gridId()).toBeNull();
  });
});
