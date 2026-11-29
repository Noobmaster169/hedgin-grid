import type pg from "pg";
import { openStore } from "./open.js";
import { type Db, withTx } from "./pg.js";

/**
 * `npm run import-json -- --reset`: removes what an earlier import (and the new bot after it) stored for
 * the vault's account, so a later cutover can import again. For a rollback: once the old bot trades again
 * the database's copy of the grid is stale. The account row stays. RPC usage is not kept per account: all
 * of it goes.
 */
export interface ResetCounts {
  grids: number;
  orders: number;
  fills: number;
  orderTxs: number;
  events: number;
  pnlSnapshots: number;
  alerts: number;
  funding: number;
  /** Every `rpc_usage` row: the table is not per account. */
  usage: number;
}

const COUNTS: Record<keyof ResetCounts, string> = {
  grids: "select count(*)::int as n from grid where account_id = $1",
  orders: "select count(*)::int as n from grid_order where grid_id in (select id from grid where account_id = $1)",
  fills: "select count(*)::int as n from fill where grid_id in (select id from grid where account_id = $1)",
  orderTxs: "select count(*)::int as n from order_tx where grid_id in (select id from grid where account_id = $1)",
  events: "select count(*)::int as n from grid_event where grid_id in (select id from grid where account_id = $1)",
  pnlSnapshots: "select count(*)::int as n from pnl_snapshot where grid_id in (select id from grid where account_id = $1)",
  alerts: "select count(*)::int as n from alert where account_id = $1 or grid_id in (select id from grid where account_id = $1)",
  funding: "select count(*)::int as n from funding_payment where account_id = $1",
  usage: "select count(*)::int as n from rpc_usage where $1::bigint is not null",
};

async function count(c: Db["pool"] | pg.PoolClient, accountId: number): Promise<ResetCounts> {
  const out = {} as ResetCounts;
  for (const [k, sql] of Object.entries(COUNTS)) out[k as keyof ResetCounts] = (await c.query(sql, [accountId])).rows[0].n;
  return out;
}

export const resetCounts = (db: Db, accountId: number): Promise<ResetCounts> => count(db.pool, accountId);

/** Deletes them in one transaction; returns what was deleted. */
export async function resetAccount(db: Db, accountId: number): Promise<ResetCounts> {
  return withTx(db, async (c) => {
    const n = await count(c, accountId);
    await c.query("delete from alert where account_id = $1 or grid_id in (select id from grid where account_id = $1)", [accountId]);
    await c.query("delete from funding_payment where account_id = $1", [accountId]);
    // orders, fills, transactions, events and snapshots go with their grid (on delete cascade)
    await c.query("delete from grid where account_id = $1", [accountId]);
    await c.query("delete from rpc_usage");
    return n;
  });
}

export const countsText = (n: ResetCounts): string =>
  `${n.grids} grids, ${n.orders} resting orders, ${n.fills} fills, ${n.orderTxs} order transactions, ${n.events} events, ${n.pnlSnapshots} P&L snapshots, ${n.alerts} alerts, ${n.funding} funding rows, ${n.usage} RPC usage rows (all of them: usage is not per account)`;

/**
 * Opens the database as the service does (migrate, the account's row, its lock: `AccountLocked` while a
 * bot holds the vault), prints the counts, and deletes only when `yes`.
 */
export async function runReset(url: string, account: { vault: string; trader: string; signer: string }, o: { yes: boolean; out(line: string): void }): Promise<{ counts: ResetCounts; deleted: boolean }> {
  const opened = await openStore(url, account, { log: o.out, onLockGone: () => undefined });
  try {
    if (!o.yes) {
      const counts = await resetCounts(opened.db, opened.accountId);
      o.out(`would delete, for vault ${account.vault} (account ${opened.accountId}): ${countsText(counts)}`);
      o.out("nothing was deleted. To delete them: npm run import-json -- --reset --yes-delete");
      return { counts, deleted: false };
    }
    if (!opened.held()) throw new Error(`lost the lock on vault ${account.vault}: nothing was deleted`);
    const counts = await resetAccount(opened.db, opened.accountId);
    o.out(`deleted, for vault ${account.vault} (account ${opened.accountId}): ${countsText(counts)}`);
    o.out("the account row stays. Import again with: npm run import-json");
    return { counts, deleted: true };
  } finally {
    await opened.close();
  }
}
