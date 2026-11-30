/**
 * What the page shows in red under the header. Conditions (a halted grid, a fill stream down for 2 minutes
 * while a grid runs) are worked out from the current state and clear once resolved. Events (fills the stream
 * missed while it was live, a failed or unconfirmed close, a stop price reached) stay until someone dismisses them.
 */
import type { GridState } from "./grid.js";
import type { AccountMargin, GuardFinding } from "./margin.js";
import type { Store } from "./store/store.js";

/** The account guard's findings (`margin.ts`), shown while they hold. */
export type GuardKind = "over-allocated" | "margin-low" | "grid-over-budget";
export type AlertKind = "halt" | "resume-failed" | "stream-down" | GuardKind | "missed-while-live" | "close-failed" | "close-unconfirmed" | "stop-triggered" | "duplicate-grid";
export type EventKind = Exclude<AlertKind, "halt" | "resume-failed" | "stream-down" | GuardKind>;
/** `at`: when it happened or began; null when unknown (a halt's time isn't recorded). `gridId`: the grid it is about; null for the account's (the stream) or one raised with no grid. */
export interface Alert { id: string; kind: AlertKind; message: string; at: number | null; dismissible: boolean; gridId: number | null }

export const STREAM_DOWN_ALERT_MS = 120_000;
/** Ends a halted grid's reason when its cancel-all failed (stored with it): its orders may still be on the book. */
export const CANCEL_FAILED_TAIL = " (its orders could NOT be cancelled: press Stop to cancel them)";
/** Ends the halt alert of a grid whose orders vanished while the account's margin was low. */
export const PHOENIX_CANCELS = " Phoenix cancels an account's orders when its equity falls below its cancel margin.";
const SHOW_EVENTS = 20;
/** Events kept in memory, the newest; older ones stay open in the store. */
const KEEP_EVENTS = 200;

export interface AlertInputs {
  /**
   * `resumeFailed`: its resume at startup left it with no state (see `GridView`). `marginLowHalt`: it halted
   * because none of its orders were on the book while the account's margin was low (Phoenix's cancel).
   */
  grids: { id: number; symbol: string; status: GridState["status"]; haltReason: string | null; resumeFailed?: boolean; marginLowHalt?: boolean }[];
  /** The account guard's alerts as of its last run (`guardAlert`). */
  guard?: Alert[];
  stream: "off" | "connecting" | "live" | "offline";
  /** When the stream got its current status (ms). */
  streamSince: number;
  now: number;
  /** How often each market's book check runs (config `bookCheckSeconds`). */
  bookCheckSeconds: number;
}

/** An interval as the alerts word it: whole minutes as "N min", anything else as "N s". */
export function intervalText(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

/**
 * Events are rows of the store's `alert` table (id `e:<row id>`), kept in step in memory so a list never
 * waits on the database. An event the store could not take is still shown (id `m:<n>`), until dismissed or
 * the process restarts.
 */
export class Alerts {
  /** Oldest first. */
  private events: Alert[] = [];
  private seq = 0;

  constructor(
    private readonly store: Pick<Store, "addAlert" | "dismissAlert" | "openAlerts">,
    private readonly accountId: number,
    private readonly log: (msg: string) => void,
  ) {}

  /** The account's open events, from the store (at startup). */
  async load(): Promise<void> {
    const rows = await this.store.openAlerts(this.accountId);
    this.events = rows.slice(-KEEP_EVENTS).map((r) => ({ id: `e:${r.id}`, kind: r.kind as EventKind, message: r.message, at: r.at, dismissible: true, gridId: r.gridId }));
  }

  /** Never rejects: an event the store refuses is logged and shown all the same. */
  async raise(kind: EventKind, message: string, at: number, gridId?: number): Promise<void> {
    let id: string;
    try {
      id = `e:${await this.store.addAlert({ accountId: this.accountId, gridId: gridId ?? null, kind, message, at })}`;
    } catch (e) {
      this.log(`could not store the ${kind} alert (shown until a restart): ${e instanceof Error ? e.message : String(e)}`);
      id = `m:${++this.seq}`;
    }
    this.events = [...this.events, { id, kind, message, at, dismissible: true, gridId: gridId ?? null }].slice(-KEEP_EVENTS);
  }

  /** False when no event has that id (already dismissed, or a condition). Rejects when the store fails. */
  async dismiss(id: string): Promise<boolean> {
    if (!this.events.some((a) => a.id === id)) return false;
    if (id.startsWith("e:")) await this.store.dismissAlert(Number(id.slice(2)), Date.now());
    const before = this.events.length;
    this.events = this.events.filter((a) => a.id !== id);
    return this.events.length < before;
  }

  list(s: AlertInputs): Alert[] {
    const out: Alert[] = [];
    for (const g of s.grids) {
      if (g.resumeFailed) {
        out.push({ id: `resume-failed:${g.id}`, kind: "resume-failed", message: `Grid #${g.id} on ${g.symbol} could not be loaded at startup, so its orders are not being managed. Press Stop to try again, or Close position to cancel its orders and close the position.`, at: null, dismissible: false, gridId: g.id });
        continue;
      }
      if (g.status === "halted") {
        const tail = g.haltReason?.endsWith(CANCEL_FAILED_TAIL) ? "Its orders may still be on the book: press Stop to cancel them. The position is left open." : "Its orders were cancelled; the position is left open.";
        out.push({ id: `halt:${g.id}`, kind: "halt", message: `${g.symbol} grid halted: ${g.haltReason ?? "unknown reason"}. ${tail}${g.marginLowHalt ? PHOENIX_CANCELS : ""}`, at: null, dismissible: false, gridId: g.id });
      }
    }
    out.push(...(s.guard ?? []));
    if (s.grids.some((g) => g.status === "running" || g.status === "starting") && s.stream !== "live" && s.now - s.streamSince >= STREAM_DOWN_ALERT_MS) {
      const mins = Math.floor((s.now - s.streamSince) / 60_000);
      out.push({ id: "stream-down", kind: "stream-down", message: `Fill stream down for ${mins} min: fills reach the grid only through book checks (every ${intervalText(s.bookCheckSeconds)}) until it reconnects.`, at: s.streamSince, dismissible: false, gridId: null });
    }
    return [...out, ...this.events.slice(-SHOW_EVENTS).reverse()];
  }
}

const usd = (n: number) => `$${n.toFixed(2)}`;
/** `−$12.34` below zero (one that rounds to 0.00 shows unsigned). */
const signedUsd = (n: number) => {
  const t = Math.abs(n).toFixed(2);
  return n < 0 && t !== "0.00" ? `−$${t}` : `$${t}`;
};

/**
 * One finding of the account guard as an alert: it clears when the guard no longer finds it. Every figure is
 * `margin.ts`'s, formatted. `grid`: the grid a `grid-over-budget` finding is about (null for the others);
 * `since`: when the finding began.
 */
export function guardAlert(f: GuardFinding, a: AccountMargin, grid: { id: number; symbol: string; budgetUsd: number } | null, since: number | null): Alert | null {
  const alert = (id: string, kind: GuardKind, message: string, gridId: number | null = null): Alert => ({ id, kind, message, at: since, dismissible: false, gridId });
  switch (f.kind) {
    case "over-allocated":
      if (a.outsideMarginUsd > 0) return alert("over-allocated", f.kind, `Your grids' budgets and your other positions' margin no longer fit your account: ${usd(a.allocatedUsd)} is set aside but the account's equity on Phoenix is about ${usd(a.equityUsd)} (${usd(f.shortUsd)} short). Add margin, stop a grid or reduce a position.`);
      return alert("over-allocated", f.kind, `Your grids' budgets no longer fit your account: ${usd(a.allocatedUsd)} is set aside but the account's equity on Phoenix is about ${usd(a.equityUsd)} (${usd(f.shortUsd)} short). Add margin or stop a grid.`);
    case "margin-low":
      return alert("margin-low", f.kind, `Account margin is low: equity is about ${usd(f.equityUsd)} and Phoenix cancels every resting order of the account below about ${usd(f.cancelMarginUsd)}. Add margin or stop a grid.`);
    case "grid-over-budget":
      if (!grid) return null;
      return alert(`grid-over-budget:${grid.id}`, f.kind, `${grid.symbol} grid #${grid.id} has used up its budget: ${signedUsd(f.budgetLeftUsd)} is left of ${usd(grid.budgetUsd)}, below the ${usd(f.maintenanceUsd)} its position needs. It is now leaning on the rest of the account.`, grid.id);
  }
}
