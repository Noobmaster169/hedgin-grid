import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../../src/engine.js";
import { engineStore } from "../../src/store/engineStore.js";
import { AccountLocked, DatabaseUnreachable, openStore, type OpenedStore } from "../../src/store/open.js";
import { type Db, migrate, openDb } from "../../src/store/pg.js";
import { PgStore } from "../../src/store/pgStore.js";
import { CFG, fakeExchange, T } from "../fakeExchange.js";
import { perpMarket } from "./store.contract.js";

const URL = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = { onLockGone: () => undefined, log: () => undefined };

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

  it("kill and restart: the grid resumes from Postgres with no duplicate order", async () => {
    const o = await open("vault-restart");
    const { x, deps } = fakeExchange();
    const ea = engineStore(o.store, o.accountId);
    const a = new Engine({ ...deps, save: ea.save, load: ea.load });
    expect(await a.start(CFG)).toEqual({ ok: true });
    await a.onFill(x.fill(T(99), "s1:0"));
    expect(x.placed).toHaveLength(21);
    // a new process: a new store over its own pool, the same database and exchange
    const db2 = openDb(url);
    try {
      const eb = engineStore(new PgStore(db2), o.accountId);
      const b = new Engine({ ...deps, save: eb.save, load: eb.load });
      await b.resume();
      expect(x.placed).toHaveLength(21);
      expect(b.state().grid?.e).toBe(9);
      expect(b.state().grid?.status).toBe("running");
      expect(eb.gridId()).toBe(ea.gridId());
    } finally {
      await db2.close();
    }
  });

  it("the database going away mid-run sends nothing and does not crash; when it returns a check recovers", async () => {
    let o = await open("vault-outage");
    const { x, deps } = fakeExchange();
    let es = engineStore(o.store, o.accountId);
    const e = new Engine({ ...deps, save: (s, sync) => es.save(s, sync), load: () => es.load() });
    expect(await e.start(CFG)).toEqual({ ok: true });
    const placed = x.placed.length;

    // 1. the connection a fill's save takes is killed under it
    type Client = { query: (q: string) => Promise<{ rows: { pid: number }[] }> };
    const pool = o.db.pool as unknown as { connect: () => Promise<Client> };
    const connect = pool.connect.bind(pool);
    let armed = true;
    pool.connect = async () => {
      const c = await connect();
      if (armed) {
        armed = false;
        const pid = (await c.query("select pg_backend_pid() as pid")).rows[0]!.pid;
        await admin.pool.query("select pg_terminate_backend($1)", [pid]);
      }
      return c;
    };
    await e.onFill(x.fill(T(99), "s1:0"));
    expect(armed).toBe(false);
    expect(x.placed).toHaveLength(placed);
    expect(e.state().grid?.e).toBe(10);
    // every other connection of the pool is killed too (not the account lock's)
    await admin.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1 and pid not in (select pid from pg_locks where locktype = 'advisory')",
      [`svc_${schema}`],
    );
    // the pool has noticed: its killed idle connections are gone from it
    for (let i = 0; i < 200 && o.db.pool.idleCount > 0; i++) await sleep(10);
    expect(o.db.pool.idleCount).toBe(0);
    // a check finds the fill on the chain and places its counter order once its save commits
    await e.check();
    expect(e.state().grid?.e).toBe(9);
    expect(x.placed).toHaveLength(placed + 1);

    // 2. the pool is closed: every save fails at once
    const gridId = es.gridId();
    await o.close();
    opened.splice(opened.indexOf(o), 1);
    const before = x.placed.length;
    await e.onFill(x.fill(T(98), "s2:0"));
    await e.check();
    expect(x.placed).toHaveLength(before);
    expect(e.state().grid?.status).toBe("running");
    expect(x.logs.join("\n")).toMatch(/pool/i);

    // 3. the database is back (the process opens it again): the next check recovers
    o = await open("vault-outage");
    es = engineStore(o.store, o.accountId);
    expect(await es.load()).not.toBeNull();
    expect(es.gridId()).toBe(gridId);
    await e.check();
    expect(e.state().grid?.e).toBe(8);
    expect(x.placed).toHaveLength(before + 1);
    expect((await o.store.getGrid(gridId!))?.state.e).toBe(8);
  });
});
