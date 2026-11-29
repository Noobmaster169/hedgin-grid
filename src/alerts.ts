/**
 * What the page shows in red under the header. Conditions (a halted grid, a fill stream down for 2 minutes
 * while a grid runs) are worked out from the current state and clear once resolved. Events (fills the stream
 * missed while it was live, a failed or unconfirmed close, a stop price reached) stay until someone dismisses them.
 */
import type { GridState } from "./grid.js";

export type AlertKind = "halt" | "stream-down" | "missed-while-live" | "close-failed" | "close-unconfirmed" | "stop-triggered";
/** `at`: when it happened or began; null when unknown (a halt's time isn't recorded). */
export interface Alert { id: string; kind: AlertKind; message: string; at: number | null; dismissible: boolean }

export const STREAM_DOWN_ALERT_MS = 120_000;
const KEEP_EVENTS = 20;

export interface AlertInputs {
  grid: { status: GridState["status"]; haltReason: string | null } | null;
  stream: "off" | "connecting" | "live" | "offline";
  /** When the stream got its current status (ms). */
  streamSince: number;
  now: number;
}

export class Alerts {
  private events: Alert[] = [];
  private seq = 0;

  raise(kind: Exclude<AlertKind, "halt" | "stream-down">, message: string, at: number) {
    this.events = [{ id: `${kind}:${++this.seq}`, kind, message, at, dismissible: true }, ...this.events].slice(0, KEEP_EVENTS);
  }

  /** False when no event has that id (already dismissed, or a condition). */
  dismiss(id: string): boolean {
    const before = this.events.length;
    this.events = this.events.filter((a) => a.id !== id);
    return this.events.length < before;
  }

  list(s: AlertInputs): Alert[] {
    const out: Alert[] = [];
    if (s.grid?.status === "halted") out.push({ id: "halt", kind: "halt", message: `Grid halted: ${s.grid.haltReason ?? "unknown reason"}. Its orders were cancelled; the position is left open.`, at: null, dismissible: false });
    if ((s.grid?.status === "running" || s.grid?.status === "starting") && s.stream !== "live" && s.now - s.streamSince >= STREAM_DOWN_ALERT_MS) {
      const mins = Math.floor((s.now - s.streamSince) / 60_000);
      out.push({ id: "stream-down", kind: "stream-down", message: `Fill stream down for ${mins} min: fills reach the grid only through book checks (every 5 min) until it reconnects.`, at: s.streamSince, dismissible: false });
    }
    return [...out, ...this.events];
  }
}
