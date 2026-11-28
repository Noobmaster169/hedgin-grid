// What the chart draws for a grid: price lines and fill markers. Pure.
import { type GridStateJson, tickUsd } from "./api.js";

export interface PriceLine { price: number; color: string; style: "dashed" | "dotted" | "solid"; title: string; width?: number }
export interface Marker { time: number; position: "belowBar" | "aboveBar"; shape: "arrowUp" | "arrowDown"; color: string; text: string }

export const COLORS = { up: "#2ebd85", down: "#f6465d", muted: "rgba(132,142,156,0.55)", text: "#848e9c" };

const clean = (x: number) => Number(x.toPrecision(12));
// past this many lines, only the bounds get an axis label, or the price axis turns into a wall of tags
const LABEL_ALL_UP_TO = 20;
const label = (k: number, last: number, side: "Buy" | "Sell" | "") => (k === 0 ? "Lower Price" : k === last ? "Upper Price" : last <= LABEL_ALL_UP_TO ? side : "");

/** One line per level, CEX style: resting buys green, sells red, the empty level grey; bounds named Upper/Lower Price. */
export function linesForGrid(g: GridStateJson): PriceLine[] {
  const t = tickUsd(g.market);
  const last = g.levelTicks.length - 1;
  return g.levelTicks.map((ticks, k) => {
    const r = g.resting[String(k)];
    const edge = k === 0 || k === last;
    if (k === g.e || !r) return { price: clean(ticks * t), color: COLORS.muted, style: "dotted", title: edge ? label(k, last, "") : "" };
    const buy = r.side === "buy";
    return { price: clean(r.priceTicks * t), color: buy ? COLORS.up : COLORS.down, style: "dashed", title: label(k, last, buy ? "Buy" : "Sell"), width: edge ? 2 : 1 };
  });
}

/**
 * While setting up: what the grid would place. Levels above the mark sell (red), below buy (green), the one
 * nearest the mark stays empty (grey). The bounds are solid so they read as the draggable handles.
 */
export function previewLines(lower: number, upper: number, levels: number, mark?: number): PriceLine[] {
  const n = Math.max(1, Math.min(60, Math.floor(levels)));
  const prices = Array.from({ length: n + 1 }, (_, k) => clean(lower + (k * (upper - lower)) / n));
  const empty = mark === undefined ? -1 : prices.reduce((best, p, k) => (Math.abs(p - mark) < Math.abs(prices[best]! - mark) ? k : best), 0);
  return prices.map((price, k) => {
    const edge = k === 0 || k === n;
    // the same rule as buildGrid: empty level nearest the mark, buys below it, sells above
    const side = empty < 0 || k === empty ? "" : k < empty ? "Buy" : "Sell";
    const color = side === "Sell" ? COLORS.down : side === "Buy" ? COLORS.up : edge ? (k === n ? COLORS.down : COLORS.up) : COLORS.muted;
    return { price, color, style: edge ? "solid" : side ? "dashed" : "dotted", title: label(k, n, side), width: edge ? 2 : 1 };
  });
}

/** ▲ under the bar for our buys, ▼ over it for our sells, oldest first (the chart requires ascending time). */
export function markersForFills(g: GridStateJson): Marker[] {
  const t = tickUsd(g.market);
  return [...(g.fills ?? [])]
    .sort((a, b) => a.t - b.t)
    .map((f) => ({
      time: Math.floor(f.t / 1000),
      position: f.side === "buy" ? "belowBar" : "aboveBar",
      shape: f.side === "buy" ? "arrowUp" : "arrowDown",
      color: f.side === "buy" ? COLORS.up : COLORS.down,
      text: `${f.side === "buy" ? "B" : "S"} ${clean(f.priceTicks * t)}`,
    }));
}

/**
 * One drag step on a bound. Dragging past the other bound swaps roles, so the bound left behind stays
 * where it was and the pointer keeps moving the one it holds.
 */
export function dragTo(s: { lower: number; upper: number; dragging: "lower" | "upper" }, p: number): { lower: number; upper: number; dragging: "lower" | "upper" } {
  const other = s.dragging === "lower" ? s.upper : s.lower;
  return p <= other ? { lower: p, upper: other, dragging: "lower" } : { lower: other, upper: p, dragging: "upper" };
}

/** A range whose bounds may have been dragged past each other. */
export const normalizeRange = (a: number, b: number) => ({ lower: Math.min(a, b), upper: Math.max(a, b) });

/** The setup handles' starting place: ±2 % of the mark. */
export const defaultRange = (mark: number) => ({ lower: clean(mark - mark * 0.02), upper: clean(mark + mark * 0.02) });

type Bar = { time: number; open: number; high: number; low: number; close: number };
/**
 * How new candles reach the chart: "update" when only the last bar changed or one bar was appended (the
 * live tick; keeps the user's scroll and zoom), "set" for a new history, "none" when nothing changed.
 */
export function candleChange(prev: readonly Bar[], next: readonly Bar[]): "none" | "update" | "set" {
  if (prev === next) return "none";
  if (!prev.length || !next.length || next[0]!.time !== prev[0]!.time) return "set";
  if (next.length === prev.length) return next[next.length - 2]?.time === prev[prev.length - 2]?.time ? "update" : "set";
  if (next.length === prev.length + 1 && next[next.length - 2]!.time === prev[prev.length - 1]!.time) return "update";
  return "set";
}
