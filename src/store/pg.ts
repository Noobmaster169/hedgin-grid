import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export interface Db {
  pool: pg.Pool;
  close(): Promise<void>;
}

const INT8 = 20;
const NUMERIC = 1700;
/** `bigint[]`, which pg-types parses but its TypeId enum leaves out. */
const INT8_ARRAY = 1016 as Parameters<typeof pg.types.getTypeParser>[0];
let parsersSet = false;

/**
 * `bigint` and `numeric` as numbers, not strings: ticks, lots and slots are far below 2^53, and USD at
 * 8 decimals is within a double's 15 digits at this service's sizes. Global to `pg`, so set once.
 */
function setParsers(): void {
  if (parsersSet) return;
  parsersSet = true;
  pg.types.setTypeParser(INT8, Number);
  pg.types.setTypeParser(NUMERIC, Number);
  const int8Strings = pg.types.getTypeParser(INT8_ARRAY) as (v: string) => (string | null)[] | null;
  pg.types.setTypeParser(INT8_ARRAY, (v: string) => int8Strings(v)?.map((x) => (x === null ? null : Number(x))) ?? null);
}

export function openDb(url: string): Db {
  setParsers();
  // a database that does not answer fails the call instead of hanging it: a connect within 10 s, a query
  // within 30 s; keep-alive notices a connection whose network went away
  const pool = new pg.Pool({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    query_timeout: 30_000,
    keepAlive: true,
    // Commits do not wait for the WAL flush. A commit is still atomic and still survives a crash of the bot
    // process; only an operating-system or Postgres crash can lose the last fraction of a second of commits,
    // and then the database is merely behind the chain, which is the case every book check already corrects
    // (the position is the truth, and an order the database forgot is found resting at its level). Set on
    // each new connection before the pool hands it out (a failure fails that connect), so it composes with
    // a URL's own `options` (the tests' search_path)
    onConnect: async (c) => {
      await c.query("set synchronous_commit = off");
    },
  });
  // an idle client that loses its connection must not take the process down; the next query reports it.
  // A checked-out client needs its own listener (see `checkOut`)
  pool.on("error", () => {});
  return { pool, close: () => pool.end() };
}

/**
 * A client out of the pool with an 'error' listener for as long as it is out: a connection lost meanwhile
 * fails the query in flight (or the next one) instead of being an uncaught 'error'. `release(broken)`
 * destroys a client that failed or whose connection was lost; a destroyed client keeps its listener, since
 * it may still emit.
 */
async function checkOut(db: Db): Promise<{ c: pg.PoolClient; release(broken?: boolean): void }> {
  const c = await db.pool.connect();
  let lost = false;
  const onError = () => {
    lost = true;
  };
  c.on("error", onError);
  return {
    c,
    release: (broken = false) => {
      if (broken || lost) return c.release(true);
      c.off("error", onError);
      c.release();
    },
  };
}

/** `migrations/` beside this module: `src/store/migrations` under tsx, `dist/store/migrations` after the build copies it. */
export function migrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "migrations");
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * Applies the `.sql` files not yet recorded in `schema_migrations`, in name order, each in its own
 * transaction, and returns their names. With `schema`, creates it if missing and migrates inside it;
 * otherwise migrates the connection's current schema. Concurrent callers are serialised by a lock.
 */
export async function migrate(db: Db, schema?: string): Promise<string[]> {
  const dir = migrationsDir();
  if (!existsSync(dir)) throw new Error(`no migrations at ${dir}`);
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const out = await checkOut(db);
  const c = out.c;
  const applied: string[] = [];
  // a failed rollback or unlock leaves the connection in doubt: it is destroyed (dropping its session lock)
  // instead of going back to the pool, and never replaces the migration's own error
  let broken = false;
  try {
    if (schema) {
      await c.query(`create schema if not exists ${quoteIdent(schema)}`);
      await c.query(`set search_path to ${quoteIdent(schema)}`);
    }
    await c.query("select pg_advisory_lock(0, hashtext('perps-grid:migrate'))");
    try {
      await c.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
      const { rows } = await c.query<{ name: string }>("select name from schema_migrations");
      const done = new Set(rows.map((r) => r.name));
      for (const file of files) {
        if (done.has(file)) continue;
        await c.query("begin");
        try {
          await c.query(readFileSync(join(dir, file), "utf8"));
          await c.query("insert into schema_migrations (name) values ($1)", [file]);
          await c.query("commit");
        } catch (e) {
          await c.query("rollback").catch(() => {
            broken = true;
          });
          throw new Error(`migration ${file} failed: ${(e as Error).message}`, { cause: e });
        }
        applied.push(file);
      }
    } finally {
      if (!broken) {
        await c.query("select pg_advisory_unlock(0, hashtext('perps-grid:migrate'))").catch(() => {
          broken = true;
        });
      }
    }
  } finally {
    // the client goes back to the pool: undo the search_path set on it
    if (schema && !broken) {
      await c.query("reset search_path").catch(() => {
        broken = true;
      });
    }
    out.release(broken);
  }
  return applied;
}

/** Runs `fn` in a transaction on one client: commits what it returns, or rolls back and rethrows. */
export async function withTx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const held = await checkOut(db);
  const c = held.c;
  let out: T;
  try {
    await c.query("begin");
    out = await fn(c);
    await c.query("commit");
  } catch (e) {
    // a connection whose rollback failed is destroyed rather than reused
    let broken = false;
    await c.query("rollback").catch(() => {
      broken = true;
    });
    held.release(broken);
    throw e;
  }
  held.release();
  return out;
}

export interface AccountLock {
  /** Unlocks and returns the connection. Never throws once the lock is lost. */
  release(): Promise<void>;
  /**
   * Resolves (never rejects) with the error when the lock's connection is lost: Postgres restarted, the
   * session was terminated, the network dropped. The lock is gone then. Never resolves after `release()`.
   */
  lost: Promise<Error>;
}

/**
 * The account's advisory lock, so only one process trades it. Held by a client taken out of the pool for
 * as long as the process runs (a session lock lives with its connection). Null when another session has it.
 */
export async function lockAccount(db: Db, accountId: number): Promise<AccountLock | null> {
  const out = await checkOut(db);
  const c = out.c;
  let got = false;
  try {
    const { rows } = await c.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [accountId]);
    got = rows[0]?.ok === true;
  } catch (e) {
    out.release(true);
    throw e;
  }
  if (!got) {
    out.release();
    return null;
  }
  // a checked-out client has no pool listener: without one, a dropped connection is an uncaught 'error'
  let released = false;
  let lostError: Error | null = null;
  let reportLost: (e: Error) => void = () => {};
  const lost = new Promise<Error>((resolve) => (reportLost = resolve));
  const onError = (e: Error) => {
    if (released || lostError) return;
    lostError = e;
    reportLost(e);
  };
  const onEnd = () => onError(new Error(`the connection holding account ${accountId}'s lock ended`));
  c.on("error", onError);
  c.on("end", onEnd);
  return {
    lost,
    release: async () => {
      if (released) return;
      released = true;
      if (lostError) {
        // the listeners stay: a dead client may still emit, and it is destroyed, never pooled
        out.release(true);
        return;
      }
      try {
        await c.query("select pg_advisory_unlock($1)", [accountId]);
        c.off("end", onEnd);
        c.off("error", onError);
        out.release();
      } catch {
        // the connection failed during the unlock: destroying it drops the session lock all the same
        out.release(true);
      }
    },
  };
}

export interface HoldOptions {
  /** Called once when the lock is lost and could not be taken again: the process must stop trading. */
  onGone(e: Error): void;
  log(msg: string): void;
  sleep?(ms: number): Promise<void>;
  /** Attempts to take the lock again, `everyMs` apart (default 15 × 2 s: 30 s). */
  tries?: number;
  everyMs?: number;
}

/**
 * The account's lock for as long as the process runs. When its connection is lost, it is taken again
 * every 2 s for up to 30 s (and the new one watched the same way); if that fails, `onGone`. Null when
 * another process holds the lock at the start.
 */
export async function holdAccountLock(db: Db, accountId: number, opts: HoldOptions): Promise<{ release(): Promise<void> } | null> {
  const first = await lockAccount(db, accountId);
  if (!first) return null;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tries = opts.tries ?? 15;
  const everyMs = opts.everyMs ?? 2_000;
  let current: AccountLock | null = first;
  let released = false;
  const watch = (lock: AccountLock) => {
    void lock.lost.then(async (e) => {
      if (released || current !== lock) return;
      current = null;
      await lock.release();
      opts.log(`lost the lock on account ${accountId} (${e.message}); taking it again`);
      let last: Error = e;
      for (let i = 0; i < tries; i++) {
        await sleep(everyMs);
        if (released) return;
        try {
          const again = await lockAccount(db, accountId);
          if (again && released) return void (await again.release());
          if (again) {
            current = again;
            opts.log(`took the lock on account ${accountId} again`);
            return watch(again);
          }
          last = new Error(`another process holds account ${accountId}'s lock`);
        } catch (err) {
          last = err instanceof Error ? err : new Error(String(err));
        }
      }
      if (!released) opts.onGone(last);
    });
  };
  watch(first);
  return {
    release: async () => {
      released = true;
      const lock = current;
      current = null;
      await lock?.release();
    },
  };
}
