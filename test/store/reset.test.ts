import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyFill, buildGrid, type FillRecord, type GridState } from "../../src/grid.js";
import { AccountLocked, openStore } from "../../src/store/open.js";
import { type Db, migrate, openDb } from "../../src/store/pg.js";
import { PgStore } from "../../src/store/pgStore.js";
import { type ResetCounts, runReset } from "../../src/store/reset.js";
import { MARKET, perpMarket } from "./store.contract.js";

const URL = process.env.TEST_DATABASE_URL;
const T0 = 1_700_000_000_000;
const quiet = { onLockGone: () => undefined, log: () => undefined };
const SYNC = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };

/** A running grid with one stream fill and its record. */
function grid(): GridState {
  const g = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 }, MARKET, 100, T0);
  if ("error" in g) throw new Error(g.error);
  const r = applyFill(g, { seq: "sigA:0", side: "buy", priceTicks: 9900, lots: 50 });
  const record: FillRecord = { t: T0 + 1, side: "buy", priceTicks: 9900, lots: 50, counter: null, sig: "sigA", seq: "sigA:0" };
  return { ...r.state, fills: [record] };
}

describe.skipIf(!URL)("import-json --reset", () => {
  const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
  const url = `${URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  let admin: Db;
  let db: Db;
  const lines: string[] = [];
  const out = (l: string) => void lines.push(l);
  const who = (vault: string) => ({ vault, trader: "t", signer: "s" });

  /** Everything an import and a running bot store for an account. */
  async function fill(store: PgStore, vault: string): Promise<number> {
    const account = await store.ensureAccount(who(vault));
    const id = await store.createGrid(account, grid(), SYNC);
    await store.addEvent(id, "fill", "fill", T0);
    await store.addPnlSnapshot(id, T0, 10000, { matchedUsd: 0, feesUsd: 0, fundingUsd: 0, floatingUsd: 0, totalUsd: 0, positionLots: 50 });
    await store.orderTxSent({ gridId: id, kind: "place", levels: [9], fast: true, computeUnits: 1, microLamports: 1, sentAt: T0, signature: `tx-${vault}` });
    await store.addAlert({ accountId: account, gridId: id, kind: "halt", message: "m", at: T0 });
    await store.addAlert({ accountId: account, gridId: null, kind: "stream", message: "m", at: T0 });
    await store.addFunding(account, [{ symbol: "SOL", at: T0, paymentUsd: -0.1, ratePct: 0.001, positionSize: 1 }]);
    return account;
  }

  beforeAll(async () => {
    admin = openDb(URL!);
    await admin.pool.query(`create schema ${schema}`);
    db = openDb(url);
    await migrate(db);
    // advisory locks are database-wide: account ids of this run's own, so parallel runs never meet
    await db.pool.query("select setval('account_id_seq', $1)", [Number.parseInt(schema.slice(2), 36)]);
    const store = new PgStore(db);
    await store.upsertMarkets([perpMarket("SOL")], 0);
    await fill(store, "vault-a");
    await fill(store, "vault-b");
    await store.addUsage([{ minute: T0, symbol: "", dimension: "kind", key: "getSlot", calls: 1, bytes: 10, billableCalls: 1 }]);
  });

  afterAll(async () => {
    await db?.close();
    await admin?.pool.query(`drop schema if exists ${schema} cascade`);
    await admin?.close();
  });

  const rows = async (table: string, where = "true") => (await db.pool.query(`select count(*)::int as n from ${table} where ${where}`)).rows[0].n as number;
  const ofB = async () => {
    const b = (await db.pool.query("select id from account where vault = 'vault-b'")).rows[0].id;
    const grids = `grid_id in (select id from grid where account_id = ${b})`;
    return [await rows("grid", `account_id = ${b}`), await rows("grid_order", grids), await rows("fill", grids), await rows("order_tx", grids), await rows("grid_event", grids), await rows("pnl_snapshot", grids), await rows("alert", `account_id = ${b}`), await rows("funding_payment", `account_id = ${b}`)];
  };
  const all: ResetCounts = { grids: 1, orders: 20, fills: 1, orderTxs: 1, events: 1, pnlSnapshots: 1, alerts: 2, funding: 1, usage: 1 };

  it("refuses while a bot holds the vault's lock", async () => {
    const bot = await openStore(url, who("vault-a"), quiet);
    try {
      await expect(runReset(url, who("vault-a"), { yes: true, out })).rejects.toThrow(AccountLocked);
    } finally {
      await bot.close();
    }
    expect(await rows("grid")).toBe(2);
  });

  it("without --yes-delete it only prints the counts", async () => {
    lines.length = 0;
    const r = await runReset(url, who("vault-a"), { yes: false, out });
    expect(r).toEqual({ counts: all, deleted: false });
    expect(lines.join("\n")).toMatch(/would delete, for vault vault-a .*: 1 grids, 20 resting orders, 1 fills, 1 order transactions, 1 events, 1 P&L snapshots, 2 alerts, 1 funding rows, 1 RPC usage rows/);
    expect(lines.join("\n")).toMatch(/nothing was deleted/);
    expect([await rows("grid"), await rows("fill"), await rows("alert"), await rows("rpc_usage")]).toEqual([2, 2, 4, 1]);
  });

  it("with --yes-delete everything of the account goes, the account row stays, another account's rows are untouched", async () => {
    const before = await ofB();
    expect(before).toEqual([1, 20, 1, 1, 1, 1, 2, 1]);
    lines.length = 0;
    expect(await runReset(url, who("vault-a"), { yes: true, out })).toEqual({ counts: all, deleted: true });
    const a = (await db.pool.query("select id from account where vault = 'vault-a'")).rows[0].id;
    const grids = `grid_id in (select id from grid where account_id = ${a})`;
    expect([await rows("grid", `account_id = ${a}`), await rows("alert", `account_id = ${a}`), await rows("funding_payment", `account_id = ${a}`), await rows("rpc_usage")]).toEqual([0, 0, 0, 0]);
    // nothing is left hanging off the deleted grids either
    expect([await rows("grid_order"), await rows("fill"), await rows("order_tx"), await rows("grid_event"), await rows("pnl_snapshot")]).toEqual([20, 1, 1, 1, 1]);
    expect(await rows("fill", grids)).toBe(0);
    expect(await rows("account", "vault = 'vault-a'")).toBe(1);
    expect(await ofB()).toEqual(before);
    expect(lines.join("\n")).toMatch(/^deleted, for vault vault-a/);
  });
});
