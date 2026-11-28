import type { TraderView } from "./useTraderView.js";

/** A view is shown only for the market it was loaded for (never a previous market's position under a new symbol). */
export const viewForSymbol = (v: (TraderView & { symbol: string }) | null, symbol: string): TraderView | null => (v && v.symbol === symbol ? v : null);

/**
 * Phoenix's view, carried forward to the live mark: P&L, position value and equity move by size × (mark now −
 * mark when Phoenix answered). Phoenix's own numbers stay the base, so its P&L definition is kept (pure).
 */
export function liveView(v: TraderView | null, markAtRead: number | undefined, markNow: number | undefined): TraderView | null {
  if (!v?.position || markAtRead === undefined || markNow === undefined) return v;
  const move = markNow - markAtRead;
  const p = v.position;
  return { ...v, equity: v.equity === null ? null : v.equity + p.size * move, position: { ...p, pnl: p.pnl + p.size * move, value: p.value + Math.abs(p.size) * move } };
}

interface StateMsg { subaccounts?: { subaccountIndex?: number; collateral?: string; positions?: { symbol?: string; basePositionLots?: string; entryPriceTicks?: string }[] }[] }

/** What in a traderState message changes Phoenix's trader view: collateral and positions (pure). */
export function traderStateKey(m: StateMsg): string {
  return JSON.stringify((m.subaccounts ?? []).map((s) => [s.subaccountIndex, s.collateral, (s.positions ?? []).map((p) => [p.symbol, p.basePositionLots, p.entryPriceTicks])]));
}
