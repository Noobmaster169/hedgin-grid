import type { CloseResult } from "./engine.js";
import type { SetTimer } from "./feed.js";
import { type Grid, msg } from "./managed.js";
import type { Store } from "./store/store.js";

/** What the manager lends a late or failed resume: its store, its log, and its grid list's upkeep. */
export interface ResumeHost {
  store: Pick<Store, "getGrid" | "saveGrid">;
  setTimer?: SetTimer;
  /** The manager is shutting down: nothing more is resumed. */
  closed(): boolean;
  event(g: Grid, kind: string, message: string): void;
  /** Brings feeds and the stream in line (the manager's `sync`). */
  sync(): void;
  /** Takes the grid out of the manager's list (its market is free). */
  remove(g: Grid): void;
  /** The page's state changed. */
  changed(): void;
  /** A resume in flight: the account guard waits for it (`AccountWatch.during`). */
  during<T>(g: Grid, p: Promise<T>): Promise<T>;
}

/** How long a grid with a transaction still unknown at startup waits before its first check. */
const UNKNOWN_TX_WAIT_MS = 2_000;
const realTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/** A resume (or its retry) finished: with no state in its engine, the grid is a failed resume. */
export function resumed(h: ResumeHost, g: Grid) {
  g.resuming = false;
  const failed = g.engine.current() === null;
  if (failed && !g.failed) h.event(g, "error", `grid #${g.id} could not be loaded; its orders are not managed until its Stop loads it or Close position closes it`);
  g.failed = failed;
}

/**
 * A grid with a transaction still unknown at startup resumes a moment later, off the queue: by then that
 * transaction has landed (its check reads at the current slot) or the next periodic check finds it. A
 * throw is logged against the grid and goes no further. Marks it waiting at once; its wait starts when
 * the returned function is called.
 */
export function resumeLate(h: ResumeHost, g: Grid): () => void {
  let begin: () => void = () => undefined;
  const gate = new Promise<void>((r) => (begin = r));
  g.waiting = gate
    .then(() => new Promise<void>((r) => (h.setTimer ?? realTimer)(r, UNKNOWN_TX_WAIT_MS)))
    .then(() => (h.closed() ? undefined : h.during(g, g.engine.resume())))
    .catch((e) => h.event(g, "error", `resume failed: ${msg(e)}`))
    .finally(() => {
      if (!h.closed()) resumed(h, g);
      g.waiting = null;
      h.sync();
      h.changed();
    });
  return begin;
}

/**
 * Stop on a failed resume: the row is read again (what the store holds now) and the engine resumes it once
 * more. The grid is a failed resume still when that leaves its engine with no state.
 */
export async function retryResume(h: ResumeHost, g: Grid): Promise<void> {
  g.resuming = true;
  try {
    const row = await h.store.getGrid(g.id!);
    // a transaction found confirmed at startup still raises its first check
    if (row) g.stored = { ...row, sync: { ...row.sync, txSlot: Math.max(row.sync.txSlot, g.stored?.sync.txSlot ?? 0) } };
  } catch (e) {
    h.event(g, "error", `could not read grid #${g.id} again: ${msg(e)}`);
  }
  try {
    await h.during(g, g.engine.resume());
  } finally {
    resumed(h, g);
    h.sync();
    h.changed();
  }
}

/**
 * Close position on a market whose grid is a failed resume: its engine (with no grid) cancels the market's
 * orders and closes the whole position. Once that is done the row is stored stopped and the market freed. The
 * grid is busy meanwhile: a Stop then would resume it behind the close.
 */
export async function closeFailed(h: ResumeHost, g: Grid, symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }> {
  g.closing = true;
  try {
    return await closeNow(h, g, symbol);
  } finally {
    g.closing = false;
  }
}

async function closeNow(h: ResumeHost, g: Grid, symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }> {
  let r: CloseResult | { status: 400 | 409; error: string } = await g.engine.closePosition(symbol);
  if ("status" in r && r.status === 400) {
    // no position: its orders still rest (the engine cancels only before a close)
    try {
      await g.chain!.cancelAll(symbol);
      r = { nothing: "no position to close; the grid's orders were cancelled" };
    } catch (e) {
      return { status: 409, error: `could not cancel the grid's orders: ${msg(e)}` };
    }
  }
  if ("status" in r || "error" in r) return r;
  const stored = g.stored!;
  try {
    // its state may be what its engine could not read: only the row's own fields are written
    await h.store.saveGrid(g.id!, { ...stored.state, status: "stopped", stoppedBy: "user", resting: {}, fills: [], appliedSeqs: [] }, stored.sync);
  } catch (e) {
    h.event(g, "error", `the position was closed, but grid #${g.id} could not be stored as stopped: ${msg(e)}`);
    return r;
  }
  h.event(g, "stop", `grid #${g.id} (it could not be loaded) stopped: its orders cancelled and its position closed`);
  g.feed?.close();
  h.remove(g);
  h.sync();
  h.changed();
  return r;
}
