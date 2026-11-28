// Perps market details and pane sizing for the terminal. Pure.

const HORIZONS = { "1h": { hours: 1, decimals: 4 }, "1d": { hours: 24, decimals: 4 }, "1y": { hours: 24 * 365, decimals: 2 } } as const;

/** Phoenix's hourly funding rate (already in percent) held flat over a horizon, not compounded (as venues quote APR). */
export const fundingOver = (hourlyPercent: number, horizon: keyof typeof HORIZONS): string => {
  const h = HORIZONS[horizon];
  const v = hourlyPercent * h.hours;
  return `${Object.is(Number(v.toFixed(h.decimals)), -0) ? (0).toFixed(h.decimals) : v.toFixed(h.decimals)}%`;
};

/** Time to the next hourly funding, mm:ss. */
export function fundingCountdown(nowMs: number): string {
  const left = 3600 - (Math.floor(nowMs / 1000) % 3600);
  return `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
}

/** Open interest (base units) valued at the mark, in USD. */
export const openInterestUsd = (s: { openInterest: number; mark: number } | undefined): number | null => (s ? s.openInterest * s.mark : null);

export type Pane = "bottom" | "side";
const LIMITS = { bottom: { min: 120, maxShare: 0.7 }, side: { min: 300, max: 560 } } as const;
export const DEFAULT_PANE = { bottom: 240, side: 340 } as const;

/** A dragged pane size kept usable: the bottom panel 120 px to 70 % of the window height, the side panel 300–560 px. */
export function clampPane(pane: Pane, px: number, viewport: number): number {
  if (pane === "bottom") return Math.round(Math.min(Math.max(px, LIMITS.bottom.min), viewport * LIMITS.bottom.maxShare));
  return Math.round(Math.min(Math.max(px, LIMITS.side.min), LIMITS.side.max));
}
