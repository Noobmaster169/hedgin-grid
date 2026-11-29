import { type Db, holdAccountLock, migrate, openDb } from "./pg.js";
import { PgStore } from "./pgStore.js";

/** Another process holds the vault's lock: this one must not trade it. */
export class AccountLocked extends Error {
  constructor(vault: string) {
    super(`another perps-grid process is trading vault ${vault}`);
    this.name = "AccountLocked";
  }
}

export interface OpenedStore {
  db: Db;
  store: PgStore;
  accountId: number;
  /** Releases the account lock, then closes the pool (which waits for the lock's connection). */
  close(): Promise<void>;
}

/**
 * The service's startup on the database, in this order: connect, migrate, the account's row, the account's
 * lock. Throws `AccountLocked` (with nothing read and the pool closed) when another process holds the lock.
 * `onLockGone`: the lock was lost and could not be taken again (see `holdAccountLock`).
 */
export async function openStore(url: string, account: { vault: string; trader: string; signer: string }, opts: { onLockGone(e: Error): void; log(msg: string): void }): Promise<OpenedStore> {
  const db = openDb(url);
  try {
    await migrate(db);
    const store = new PgStore(db);
    const accountId = await store.ensureAccount(account);
    const lock = await holdAccountLock(db, accountId, { onGone: opts.onLockGone, log: opts.log });
    if (!lock) throw new AccountLocked(account.vault);
    return {
      db,
      store,
      accountId,
      close: async () => {
        await lock.release();
        await db.close();
      },
    };
  } catch (e) {
    await db.close().catch(() => undefined);
    throw e;
  }
}
