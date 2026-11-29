/**
 * What the page shows in red under the header. Conditions (a halted grid, a fill stream down for 2 minutes
 * while a grid runs) are worked out from the current state and clear once resolved. Events (fills the stream
 * missed while it was live, a failed or unconfirmed close, a stop price reached) stay until someone dismisses them.
 */
import type { GridState } from "./grid.js";
import type { Store } from "./store/store.js";

export type AlertKind = "halt" | "resume-failed" | "stream-down" | "missed-while-live" | "close-failed" | "close-unconfirmed" | "stop-triggered" | "duplicate-grid";
export type EventKind = Exclude<AlertKind, "halt" | "resume-failed" | "stream-down">;
/** `at`: when it happened or began; null when unknown (a halt's time isn't recorded). `gridId`: the grid it is about; null for the account's (the stream) or one raised with no grid. */
export interface Alert { id: string; kind: AlertKind; message: string; at: number | null; dismissible: boolean; gridId: number | null }

export const STREAM_DOWN_ALERT_MS = 120_000;
const SHOW_EVENTS = 20;
/** Events kept in memory, the newest; older ones stay open in the store. */
const KEEP_EVENTS = 200;

export interface AlertInputs {
  /** `resumeFailed`: its resume at startup left it with no state (see `GridView`). */
  grids: { id: number; symbol: string; status: GridState["status"]; haltReason: string | null; resumeFailed?: boolean }[];
  stream: "off" | "connecting" | "live" | "offline";
  /** When the stream got its current status (ms). */
  streamSince: number;
  now: number;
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
      if (g.status === "halted") out.push({ id: `halt:${g.id}`, kind: "halt", message: `${g.symbol} grid halted: ${g.haltReason ?? "unknown reason"}. Its orders were cancelled; the position is left open.`, at: null, dismissible: false, gridId: g.id });
    }
    if (s.grids.some((g) => g.status === "running" || g.status === "starting") && s.stream !== "live" && s.now - s.streamSince >= STREAM_DOWN_ALERT_MS) {
      const mins = Math.floor((s.now - s.streamSince) / 60_000);
      out.push({ id: "stream-down", kind: "stream-down", message: `Fill stream down for ${mins} min: fills reach the grid only through book checks (every 5 min) until it reconnects.`, at: s.streamSince, dismissible: false, gridId: null });
    }
    return [...out, ...this.events.slice(-SHOW_EVENTS).reverse()];
  }
}
