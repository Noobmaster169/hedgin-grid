import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyFill, buildGrid } from "../../src/grid.js";
import { type Db, migrate, openDb } from "../../src/store/pg.js";
import { PgStore } from "../../src/store/pgStore.js";
import { MARKET, perpMarket, storeContract } from "./store.contract.js";

const URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!URL)("PgStore", () => {
  const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
  let admin: Db;
  let db: Db;

  beforeAll(async () => {
    admin = openDb(URL!);
    await admin.pool.query(`create schema ${schema}`);
    db = openDb(`${URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`);
    await migrate(db);
  });

  afterAll(async () => {
    await db?.close();
    await admin?.pool.query(`drop schema if exists ${schema} cascade`);
    await admin?.close();
  });

  storeContract(async () => new PgStore(db));

  it("a store that did not save the grid before rewrites all its orders", async () => {
    const g = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 }, MARKET, 100, 0);
    if ("error" in g) throw new Error(g.error);
    const sync = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };
    const first = new PgStore(db);
    const account = await first.ensureAccount({ vault: "vault-fallback", trader: "t", signer: "s" });
    await first.upsertMarkets([perpMarket("SOL")], 0);
    const id = await first.createGrid(account, g, sync);
    const moved = { ...g, resting: { 3: { side: "buy" as const, priceTicks: 9250, remainingLots: 7, counter: true } } };
    await new PgStore(db).saveGrid(id, moved, sync);
    expect((await first.getGrid(id))!.state.resting).toEqual(moved.resting);
  });

  it("a fill rewrites the filled level's and the counter level's order rows and no other", async () => {
    const g = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 }, MARKET, 100, 0);
    if ("error" in g) throw new Error(g.error);
    const sync = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };
    const store = new PgStore(db);
    const account = await store.ensureAccount({ vault: "vault-diff", trader: "t", signer: "s" });
    await store.upsertMarkets([perpMarket("SOL")], 0);
    const id = await store.createGrid(account, g, sync);
    const versions = async () => new Map((await db.pool.query("select level, xmin::text as v from grid_order where grid_id = $1", [id])).rows.map((r) => [r.level, r.v]));
    const before = await versions();
    await store.saveGrid(id, applyFill(g, { seq: "sigA:0", side: "buy", priceTicks: 9900, lots: 50 }).state, sync);
    const after = await versions();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k)).sort((a, b) => a - b);
    expect(changed).toEqual([9, 10]);
  });
});
