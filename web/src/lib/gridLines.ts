// What the chart draws for a grid: price lines and fill markers. Pure.
import { type GridStateJson, tickUsd } from "./api.js";

export interface PriceLine { price: number; color: string; style: "dashed" | "dotted" | "solid"; title: string; width?: number }
export interface Marker { time: number; position: "belowBar" | "aboveBar"; shape: "arrowUp" | "arrowDown"; color: string; text: string }

export const COLORS = { up: "#34d399", down: "#f87171", muted: "rgba(255,255,255,0.28)", faint: "rgba(56,189,248,0.35)", accent: "#38bdf8" };

const clean = (x: number) => Number(x.toPrecision(12));

/** One line per level: resting buys green dashed, sells red dashed, the empty level a faint dotted line. */
export function linesForGrid(g: GridStateJson): PriceLine[] {
  const t = tickUsd(g.market);
  const last = g.levelTicks.length - 1;
  return g.levelTicks.map((ticks, k) => {
    const r = g.resting[String(k)];
    const title = k === 0 ? "lower" : k === last ? "upper" : "";
    if (k === g.e || !r) return { price: clean(ticks * t), color: COLORS.muted, style: "dotted", title };
    return { price: clean(r.priceTicks * t), color: r.side === "buy" ? COLORS.up : COLORS.down, style: "dashed", title };
  });
}

/** While setting up: solid accent bounds, faint dotted levels between. */
export function previewLines(lower: number, upper: number, levels: number): PriceLine[] {
  const n = Math.max(1, Math.min(60, Math.floor(levels)));
  return Array.from({ length: n + 1 }, (_, k) => {
    const edge = k === 0 || k === n;
    return { price: clean(lower + (k * (upper - lower)) / n), color: edge ? COLORS.accent : COLORS.faint, style: edge ? "solid" : "dotted", title: k === 0 ? "lower" : k === n ? "upper" : "", width: edge ? 2 : 1 };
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
