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
  const pool = new pg.Pool({ connectionString: url });
  // an idle client that loses its connection must not take the process down; the next query reports it
  pool.on("error", () => {});
  return { pool, close: () => pool.end() };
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
  const c = await db.pool.connect();
  const applied: string[] = [];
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
          await c.query("rollback");
          throw new Error(`migration ${file} failed: ${(e as Error).message}`, { cause: e });
        }
        applied.push(file);
      }
    } finally {
      await c.query("select pg_advisory_unlock(0, hashtext('perps-grid:migrate'))");
    }
  } finally {
    // the client goes back to the pool: undo the search_path set on it
    if (schema) await c.query("reset search_path").catch(() => {});
    c.release();
  }
  return applied;
}

/** Runs `fn` in a transaction on one client: commits what it returns, or rolls back and rethrows. */
export async function withTx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.pool.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * The account's advisory lock, so only one process trades it. Held by a client taken out of the pool for
 * as long as the process runs (a session lock lives with its connection). Null when another session has it.
 */
export async function lockAccount(db: Db, accountId: number): Promise<{ release(): Promise<void> } | null> {
  const c = await db.pool.connect();
  let got = false;
  try {
    const { rows } = await c.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [accountId]);
    got = rows[0]?.ok === true;
  } catch (e) {
    c.release(true);
    throw e;
  }
  if (!got) {
    c.release();
    return null;
  }
  return {
    release: async () => {
      try {
        await c.query("select pg_advisory_unlock($1)", [accountId]);
      } finally {
        c.release();
      }
    },
  };
}
