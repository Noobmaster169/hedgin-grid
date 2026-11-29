import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GridConfig } from "../../src/grid.js";
import { AccountLocked, DatabaseUnreachable, openStore, type OpenedStore } from "../../src/store/open.js";
import { type Db, migrate, openDb } from "../../src/store/pg.js";
import { PgStore } from "../../src/store/pgStore.js";
import type { Store } from "../../src/store/store.js";
import { flush, setup } from "../fakeChain.js";
import { CFG, T } from "../fakeExchange.js";
import { perpMarket } from "./store.contract.js";

const URL = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = { onLockGone: () => undefined, log: () => undefined };
const cfg = (symbol: string): GridConfig => ({ ...CFG, symbol });
/** Waits (up to 2 s) for `done`: a save on a real database takes more than a few turns. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await sleep(10);
};
/** Runs `step` (a check) until `done`, a few times. */
const settled = async (step: () => Promise<void>, done: () => boolean) => {
  for (let i = 0; i < 50 && !done(); i++) {
    await step();
    await sleep(20);
  }
};

describe.skipIf(!URL)("the service on Postgres", () => {
  const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
  /** Connections of this file carry an application name of their own, so a test can find exactly them. */
  const urlAs = (app: string) => `${URL}?application_name=${app}_${schema}&options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  const url = urlAs("svc");
  let admin: Db;
  const opened: OpenedStore[] = [];
  const open = async (vault: string, at = url) => {
    const o = await openStore(at, { vault, trader: "t", signer: "s" }, quiet);
    opened.push(o);
    await o.store.upsertMarkets([perpMarket("SOL")], 0);
    return o;
  };
  const connections = async (app: string): Promise<number> =>
    (await admin.pool.query("select count(*)::int as n from pg_stat_activity where application_name = $1", [`${app}_${schema}`])).rows[0].n;

  beforeAll(async () => {
    admin = openDb(URL!);
    await admin.pool.query(`create schema ${schema}`);
    const db = openDb(url);
    await migrate(db);
    // advisory locks are database-wide: account ids of this run's own, so parallel runs never meet
    await db.pool.query("select setval('account_id_seq', $1)", [Number.parseInt(schema.slice(2), 36)]);
    await db.close();
  });

  afterAll(async () => {
    for (const o of opened) await o.close().catch(() => undefined);
    await admin?.pool.query(`drop schema if exists ${schema} cascade`);
    await admin?.close();
  });

  it("a second process on the same vault is refused before it reads or sends anything", async () => {
    const first = await open("vault-two");
    const grids = async () => (await admin.pool.query(`select count(*)::int as n from ${schema}.grid`)).rows[0].n;
    const before = await grids();
    const err = await openStore(urlAs("second"), { vault: "vault-two", trader: "t", signer: "s" }, quiet).then(
      (o) => (opened.push(o), null),
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AccountLocked);
    expect((err as Error).message).toBe("another perps-grid process is trading vault vault-two");
    // nothing was written, and the refused process holds no connection (its pool is closed)
    expect(await grids()).toBe(before);
    expect(await connections("second")).toBe(0);
    // once the first one is gone, the vault can be opened again
    await first.close();
    opened.splice(opened.indexOf(first), 1);
    const again = await open("vault-two");
    expect(again.accountId).toBe(first.accountId);
  });

  it("a database that cannot be reached at startup is one line, with nothing left open", async () => {
    const err = await openStore("postgres://nobody:secret@127.0.0.1:1/none", { vault: "v", trader: "t", signer: "s" }, quiet).then(
      (o) => (opened.push(o), null),
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DatabaseUnreachable);
    expect((err as Error).message).toMatch(/^cannot reach the database \(DATABASE_URL\): .*ECONNREFUSED/);
    expect((err as Error).message).not.toMatch(/secret/);
  });

  it("the store says whether the lock is held", async () => {
    const o = await open("vault-held");
    expect(o.held()).toBe(true);
    await o.close();
    opened.splice(opened.indexOf(o), 1);
    expect(o.held()).toBe(false);
  });

  it("kill and restart: the grids resume from Postgres with no duplicate order", async () => {
    const o = await open("vault-restart");
    const a = await setup({ store: o.store, accountId: o.accountId });
    const { chain } = a;
    const sol = (await a.mgr.start(cfg("SOL"))) as { id: number };
    const btc = (await a.mgr.start(cfg("BTC"))) as { id: number };
    a.mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await until(() => chain.markets.SOL!.placed.length === 21);
    expect(chain.markets.SOL!.placed).toHaveLength(21);
    a.mgr.close();
    // a new process: a new store over its own pool, the same database and chain
    const db2 = openDb(url);
    try {
      const b = await setup({ chain, store: new PgStore(db2), accountId: o.accountId });
      await b.mgr.resumeAll();
      expect(chain.markets.SOL!.placed).toHaveLength(21);
      expect(chain.markets.BTC!.placed).toHaveLength(20);
      expect(b.mgr.live().map((g) => [g.id, g.state.status, g.state.e])).toEqual([[sol.id, "running", 9], [btc.id, "running", 10]]);
      b.mgr.close();
    } finally {
      await db2.close();
    }
  });

  it("every send of a grid is an order_tx row on Postgres, and the next process settles what was left open", async () => {
    const o = await open("vault-txs");
    const a = await setup({ store: o.store, accountId: o.accountId });
    const { chain } = a;
    const sol = (await a.mgr.start(cfg("SOL"))) as { id: number };
    a.mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await until(() => chain.markets.SOL!.placed.length === 21);
    const rows = async () =>
      (await admin.pool.query(`select kind, status, levels, fast, slot from ${schema}.order_tx where grid_id = $1 order by id`, [sol.id])).rows as { kind: string; status: string; levels: number[]; fast: boolean; slot: string | number | null }[];
    // the outcomes are queued writes: wait for the last one
    let got = await rows();
    for (let i = 0; i < 200 && (got.length === 0 || got.some((r) => r.status !== "confirmed")); i++) {
      await sleep(10);
      got = await rows();
    }
    expect(got.every((r) => r.kind === "place" && r.status === "confirmed" && r.slot !== null)).toBe(true);
    expect(got.flatMap((r) => r.levels)).toHaveLength(21);
    expect(got.at(-1)).toMatchObject({ levels: [10], fast: true });
    a.mgr.close();
    // the process died with one transaction sent and never settled
    await o.store.orderTxSent({ gridId: sol.id, kind: "place", signature: `left-${schema}`, levels: [10], fast: true, computeUnits: 1, microLamports: 1, sentAt: Date.now() - 1_000 });
    const db2 = openDb(url);
    try {
      const b = await setup({ chain, store: new PgStore(db2), accountId: o.accountId });
      await b.mgr.settleOpenTxs(async (sigs) => sigs.map(() => ({ state: "confirmed", slot: 4_242 })));
      expect(await b.store.openOrderTxs(o.accountId)).toEqual([]);
      const left = (await admin.pool.query(`select status, slot from ${schema}.order_tx where signature = $1`, [`left-${schema}`])).rows[0];
      expect([left.status, Number(left.slot)]).toEqual(["confirmed", 4_242]);
      chain.markets.SOL!.minSlots = [];
      await b.mgr.resumeAll();
      expect(chain.markets.SOL!.minSlots[0]).toBe(4_242);
      b.mgr.close();
    } finally {
      await db2.close();
    }
  });

  it("the database going away mid-run sends nothing and does not crash; when it returns a check recovers", async () => {
    let o = await open("vault-outage");
    // the process opens the database again when it is back: the manager's store follows it
    const store = new Proxy({} as Store, { get: (_t, k) => (o.store as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[k]!.bind(o.store) });
    // no log lines to the store: the connection killed below must be the one a fill's save takes
    const { chain, mgr } = await setup({ store, accountId: o.accountId, writes: { push: () => undefined } });
    const { id } = (await mgr.start(cfg("SOL"))) as { id: number };
    const sol = chain.markets.SOL!;
    const placed = sol.placed.length;
    const check = async () => {
      mgr.connected();
      await flush();
    };

    // 1. the connection a fill's save takes is killed under it
    type Client = { query: (q: string) => Promise<{ rows: { pid: number }[] }> };
    const pool = o.db.pool as unknown as { connect: (cb?: unknown) => Promise<Client> };
    const connect = pool.connect.bind(pool);
    let armed = true;
    pool.connect = async (cb?: unknown) => {
      // `pool.query` (a send's order_tx row) connects with a callback: passed through as it is
      if (cb) return connect(cb);
      const c = await connect();
      if (armed) {
        armed = false;
        const pid = (await c.query("select pg_backend_pid() as pid")).rows[0]!.pid;
        await admin.pool.query("select pg_terminate_backend($1)", [pid]);
      }
      return c;
    };
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    for (let i = 0; i < 200 && armed; i++) await sleep(10);
    await flush();
    expect(armed).toBe(false);
    expect(sol.placed).toHaveLength(placed);
    expect(mgr.live()[0]!.state.e).toBe(10);
    // every other connection of the pool is killed too (not the account lock's)
    await admin.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1 and pid not in (select pid from pg_locks where locktype = 'advisory')",
      [`svc_${schema}`],
    );
    // the pool has noticed: its killed idle connections are gone from it
    for (let i = 0; i < 200 && o.db.pool.idleCount > 0; i++) await sleep(10);
    expect(o.db.pool.idleCount).toBe(0);
    // a check finds the fill on the chain and places its counter order once its save commits
    await settled(check, () => mgr.live()[0]!.state.e === 9 && sol.placed.length === placed + 1);
    expect(mgr.live()[0]!.state.e).toBe(9);
    expect(sol.placed).toHaveLength(placed + 1);

    // 2. the pool is closed: every save fails at once
    await o.close();
    opened.splice(opened.indexOf(o), 1);
    const before = sol.placed.length;
    mgr.routeFill("SOL", chain.fill("SOL", T(98), "s2:0"));
    await flush();
    await check();
    expect(sol.placed).toHaveLength(before);
    expect(mgr.live()[0]!.state.status).toBe("running");
    expect(sol.logs.join("\n")).toMatch(/pool/i);

    // 3. the database is back (the process opens it again): the next check recovers
    o = await open("vault-outage");
    expect((await o.store.getGrid(id))?.state.status).toBe("running");
    await settled(check, () => mgr.live()[0]!.state.e === 8);
    expect(mgr.live()[0]!.state.e).toBe(8);
    expect(sol.placed).toHaveLength(before + 1);
    expect((await o.store.getGrid(id))?.state.e).toBe(8);
    mgr.close();
  });
});
