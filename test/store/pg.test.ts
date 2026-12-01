import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, holdAccountLock, lockAccount, migrate, migrationsDir, openDb, withTx } from "../../src/store/pg.js";

const URL = process.env.TEST_DATABASE_URL;

describe("migrationsDir", () => {
  it("finds the migration files next to the module", () => {
    expect(existsSync(join(migrationsDir(), "001_init.sql"))).toBe(true);
  });
});

describe.skipIf(!URL)("Postgres store", () => {
  const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
  const inSchema = `${URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  /** Advisory locks are database-wide: a key of this run's own, so parallel runs never meet. */
  const lockKey = Number.parseInt(schema.slice(2), 36);
  let admin: Db;
  let db: Db;
  let firstRun: string[];

  beforeAll(async () => {
    admin = openDb(URL!);
    await admin.pool.query(`create schema ${schema}`);
    db = openDb(inSchema);
    firstRun = await migrate(db);
  });

  afterAll(async () => {
    await db?.close();
    await admin?.pool.query(`drop schema if exists ${schema} cascade`);
    await admin?.close();
  });

  const account = async (vault: string): Promise<number> =>
    (await db.pool.query("insert into account (vault, trader, signer, label) values ($1, 't', 's', 'l') returning id", [vault])).rows[0].id;
  const market = (symbol: string) =>
    db.pool.query("insert into market (symbol, asset_id, orderbook, tick_size, base_lots_decimals, active) values ($1, 1, 'ob', 1, 2, true) on conflict do nothing", [symbol]);
  const grid = async (accountId: number, symbol: string, status: string): Promise<number> =>
    (
      await db.pool.query(
        `insert into grid (account_id, symbol, status, lower_usd, upper_usd, levels, usd_per_order, tick_size, base_lots_decimals, level_ticks, size_lots, e0, e, started_at)
         values ($1, $2, $3, 90, 110, 2, 50, 1, 2, '{90,100,110}', 5, 1, 1, now()) returning id`,
        [accountId, symbol, status],
      )
    ).rows[0].id;
  const fill = (gridId: number, seq: string) =>
    db.pool.query("insert into fill (grid_id, seq, side, price_ticks, lots, via, quote_usd, fee_usd, at) values ($1, $2, 'buy', 100.5, 3, 'stream', -3.015, 0.0003, now())", [gridId, seq]);

  it("migrate creates every table of the data model", async () => {
    expect(firstRun).toEqual(["001_init.sql", "002_halt_position.sql", "003_grid_mode.sql"]);
    const { rows } = await db.pool.query("select table_name from information_schema.tables where table_schema = current_schema() order by 1");
    expect(rows.map((r) => r.table_name)).toEqual(["account", "alert", "fill", "funding_payment", "grid", "grid_event", "grid_order", "market", "order_tx", "pnl_snapshot", "rpc_usage", "schema_migrations"]);
  });

  it("running migrate again applies nothing", async () => {
    expect(await migrate(db)).toEqual([]);
  });

  it("migrate with a schema creates it and migrates inside it", async () => {
    const other = `${schema}_m`;
    try {
      expect(await migrate(admin, other)).toEqual(["001_init.sql", "002_halt_position.sql", "003_grid_mode.sql"]);
      expect(await migrate(admin, other)).toEqual([]);
      const { rows } = await admin.pool.query("select count(*) as n from information_schema.tables where table_schema = $1", [other]);
      expect(rows[0].n).toBe(12);
    } finally {
      await admin.pool.query(`drop schema if exists ${other} cascade`);
    }
  });

  it("bigint, bigint[] and numeric come back as numbers", async () => {
    const a = await account("vault-numbers");
    await market("NUM");
    const g = await grid(a, "NUM", "stopped");
    await fill(g, "sig:0");
    const { rows } = await db.pool.query("select grid_id, price_ticks, lots from fill where grid_id = $1", [g]);
    expect(rows[0]).toEqual({ grid_id: g, price_ticks: 100.5, lots: 3 });
    const { rows: grids } = await db.pool.query("select level_ticks, size_lots, usd_per_order from grid where id = $1", [g]);
    expect(grids[0]).toEqual({ level_ticks: [90, 100, 110], size_lots: 5, usd_per_order: 50 });
  });

  it("the database refuses a second live grid on one account and market, and allows one after a stop", async () => {
    const a = await account("vault-live");
    await market("SOL");
    const first = await grid(a, "SOL", "running");
    await expect(grid(a, "SOL", "starting")).rejects.toMatchObject({ code: "23505" });
    await db.pool.query("update grid set status = 'stopped' where id = $1", [first]);
    await expect(grid(a, "SOL", "starting")).resolves.toBeTypeOf("number");
  });

  it("the database refuses the same fill twice for one grid", async () => {
    const a = await account("vault-fill");
    await market("BTC");
    const g = await grid(a, "BTC", "running");
    await fill(g, "sig:1");
    await expect(fill(g, "sig:1")).rejects.toMatchObject({ code: "23505" });
  });

  it("a second holder of the account lock gets null; after release it gets the lock", async () => {
    const other = openDb(inSchema);
    try {
      const held = await lockAccount(db, lockKey);
      expect(held).not.toBeNull();
      expect(await lockAccount(other, lockKey)).toBeNull();
      await held!.release();
      const again = await lockAccount(other, lockKey);
      expect(again).not.toBeNull();
      await again!.release();
      const after = await Promise.race([held!.lost.then(() => "lost"), new Promise((r) => setTimeout(() => r("quiet"), 50))]);
      expect(after).toBe("quiet");
    } finally {
      await other.close();
    }
  });

  it("a lock whose connection is killed reports the loss, and the account can be locked again", async () => {
    const held = await lockAccount(db, lockKey);
    expect(held).not.toBeNull();
    const { rows } = await admin.pool.query(
      "select pg_terminate_backend(pid) as killed from pg_locks where locktype = 'advisory' and objsubid = 1 and ((classid::bigint << 32) | objid::bigint) = $1",
      [lockKey],
    );
    expect(rows).toEqual([{ killed: true }]);
    expect(await held!.lost).toBeInstanceOf(Error);
    await expect(held!.release()).resolves.toBeUndefined();
    const again = await lockAccount(db, lockKey);
    expect(again).not.toBeNull();
    await again!.release();
  });

  it("withTx commits what it returns", async () => {
    const id = await withTx(db, async (c) => (await c.query("insert into account (vault, trader, signer) values ('vault-commit', 't', 's') returning id")).rows[0].id);
    const { rowCount } = await db.pool.query("select 1 from account where id = $1", [id]);
    expect(rowCount).toBe(1);
  });

  it("withTx rolls back on a throw", async () => {
    await expect(
      withTx(db, async (c) => {
        await c.query("insert into account (vault, trader, signer) values ('vault-rollback', 't', 's')");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const { rowCount } = await db.pool.query("select 1 from account where vault = 'vault-rollback'");
    expect(rowCount).toBe(0);
  });

  const kill = (pid: number) => admin.pool.query("select pg_terminate_backend($1)", [pid]);
  const lockHolders = async (key: number): Promise<number[]> =>
    (
      await admin.pool.query(
        "select pid from pg_locks where locktype = 'advisory' and objsubid = 1 and granted and ((classid::bigint << 32) | objid::bigint) = $1",
        [key],
      )
    ).rows.map((r) => r.pid);

  it("a transaction whose connection is killed rejects, and the process does not crash", async () => {
    const own = openDb(inSchema);
    try {
      await expect(
        withTx(own, async (c) => {
          const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid;
          await kill(pid);
          // the socket closes while the client is checked out and idle: an 'error' with no listener would be uncaught
          await new Promise((r) => setTimeout(r, 100));
          await c.query("select 1");
        }),
      ).rejects.toThrow();
      // the pool hands out a fresh connection afterwards
      expect((await own.pool.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    } finally {
      await own.close();
    }
  });

  it("a migration whose connection is killed rejects, and the process does not crash", async () => {
    // its own application name: other test files migrate at the same time and wait on the same lock
    const app = `migrate_${schema}`;
    const own = openDb(`${URL}?application_name=${app}&options=${encodeURIComponent(`-c search_path=${schema}`)}`);
    const blocker = await admin.pool.connect();
    try {
      // holds the migrate lock, so migrate waits on it with its client checked out
      await blocker.query("select pg_advisory_lock(0, hashtext('perps-grid:migrate'))");
      const run = migrate(own);
      let pid: number | undefined;
      for (let i = 0; i < 50 && pid === undefined; i++) {
        await new Promise((r) => setTimeout(r, 20));
        pid = (await admin.pool.query("select pid from pg_stat_activity where wait_event_type = 'Lock' and application_name = $1 limit 1", [app])).rows[0]?.pid;
      }
      expect(pid).toBeDefined();
      await kill(pid!);
      await expect(run).rejects.toThrow();
    } finally {
      await blocker.query("select pg_advisory_unlock(0, hashtext('perps-grid:migrate'))");
      blocker.release();
      await own.close();
    }
  });

  const until = async (cond: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await cond()).toBe(true);
  };

  it("holdAccountLock is not held from the moment its connection is killed until it takes the lock again", async () => {
    const gone: Error[] = [];
    const logs: string[] = [];
    // each wait before an attempt is let go by the test, so the gap without the lock can be looked at
    const gates: (() => void)[] = [];
    const sleep = () => new Promise<void>((r) => gates.push(r));
    const held = await holdAccountLock(db, lockKey, { onGone: (e) => gone.push(e), log: (m) => logs.push(m), sleep });
    expect(held).not.toBeNull();
    try {
      expect(held!.held()).toBe(true);
      const [first] = await lockHolders(lockKey);
      await kill(first!);
      await until(() => gates.length === 1);
      expect(held!.held()).toBe(false);
      expect(logs.join("\n")).toMatch(/lost the lock/);
      gates.shift()!();
      await until(() => held!.held());
      const now = await lockHolders(lockKey);
      expect(now).toHaveLength(1);
      expect(now[0]).not.toBe(first);
      // the new handle is watched too
      await kill(now[0]!);
      await until(() => gates.length === 1);
      expect(held!.held()).toBe(false);
      gates.shift()!();
      await until(() => held!.held());
      expect(gone).toEqual([]);
    } finally {
      await held!.release();
    }
    expect(held!.held()).toBe(false);
    expect(await lockHolders(lockKey)).toEqual([]);
  });

  it("holdAccountLock gives up at the first attempt that finds another process holding the lock", async () => {
    const other = openDb(inSchema);
    let gone: Error | null = null;
    let attempts = 0;
    const held = await holdAccountLock(db, lockKey, { onGone: (e) => (gone = e), log: () => undefined, sleep: async () => void attempts++ });
    try {
      const [first] = await lockHolders(lockKey);
      // the other process waits for the lock and gets it the moment our connection dies
      const theirs = other.pool.query("select pg_advisory_lock($1)", [lockKey]);
      await new Promise((r) => setTimeout(r, 50));
      await kill(first!);
      await theirs;
      await until(() => gone !== null);
      expect(gone!.message).toMatch(/another process took the lock/);
      expect(attempts).toBe(1);
      expect(held!.held()).toBe(false);
    } finally {
      await held!.release();
      await other.close();
    }
  });

  it("holdAccountLock tries for 30 s by the clock while the database cannot be reached, then gives up", async () => {
    const own = openDb(inSchema);
    let gone: Error | null = null;
    let clock = 0;
    let attempts = 0;
    let closePool!: () => void;
    const poolClosed = new Promise<void>((r) => (closePool = r));
    const held = await holdAccountLock(own, lockKey, {
      onGone: (e) => (gone = e),
      log: () => undefined,
      now: () => clock,
      // each wait moves the clock by what it was asked for; the first waits for the pool to be closed
      sleep: async (ms) => {
        await poolClosed;
        clock += ms;
        attempts++;
      },
    });
    try {
      const [first] = await lockHolders(lockKey);
      await kill(first!);
      await until(() => !held!.held());
      // the database is gone for this process: every attempt fails
      await own.close();
      closePool();
      await until(() => gone !== null);
      expect(gone!.message).toMatch(/within 30 s/);
      expect(attempts).toBe(15);
      expect(clock).toBe(30_000);
      expect(held!.held()).toBe(false);
    } finally {
      await held!.release();
    }
  });

  it("holdAccountLock returns null when another process holds the lock", async () => {
    const theirs = await lockAccount(db, lockKey);
    try {
      expect(await holdAccountLock(db, lockKey, { onGone: () => undefined, log: () => undefined })).toBeNull();
    } finally {
      await theirs!.release();
    }
  });
});
