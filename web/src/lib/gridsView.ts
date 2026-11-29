// What the page shows of the bot's grids, read from the state push (pure). No margin or P&L is worked out here:
// every figure is the bot's own (src/margin.ts, src/grid.ts); this only picks, orders and adds them up.
import type { BotState, LiveGrid } from "./api.js";

/** The live or halted grid of a market (one per market), never a stopped one. */
export function gridFor(state: BotState | null, symbol: string): LiveGrid | null {
  return state?.grids.find((g) => g.grid.config.symbol === symbol && g.grid.status !== "stopped") ?? null;
}

/**
 * How the page should show a grid:
 * - `failed`: its resume after a restart failed (the bot raises a `resume-failed` alert for it);
 * - `resuming`: still starting up after a restart (the bot lists it with no P&L and no margin yet);
 * - otherwise its own status.
 */
export type GridPhase = "failed" | "resuming" | LiveGrid["grid"]["status"];
export function gridPhase(state: BotState, g: LiveGrid): GridPhase {
  if (state.alerts.some((a) => a.kind === "resume-failed" && a.gridId === g.id)) return "failed";
  if (g.grid.status === "halted" || g.grid.status === "stopped") return g.grid.status;
  if (g.pnl === null && g.margin === null) return "resuming";
  return g.grid.status;
}

/** The account's grids together: total P&L, the sum of budgets and of budget left. A grid with none yet adds 0. */
export function accountTotals(state: BotState): { totalPnlUsd: number; budgetsUsd: number; budgetLeftUsd: number } {
  let totalPnlUsd = 0;
  let budgetsUsd = 0;
  let budgetLeftUsd = 0;
  for (const g of state.grids) {
    if (g.pnl && Number.isFinite(g.pnl.totalUsd)) totalPnlUsd += g.pnl.totalUsd;
    budgetsUsd += g.grid.config.marginBudgetUsd ?? 0;
    if (g.margin && Number.isFinite(g.margin.budgetLeftUsd)) budgetLeftUsd += g.margin.budgetLeftUsd;
  }
  return { totalPnlUsd, budgetsUsd, budgetLeftUsd };
}

export interface StripChip { id: number; symbol: string; status: GridPhase; totalUsd: number | null }
const URGENT: GridPhase[] = ["failed", "halted"];

/** One chip per live or halted grid: those needing attention (failed, halted) first, then by market. */
export function stripChips(state: BotState): StripChip[] {
  return state.grids
    .filter((g) => g.grid.status !== "stopped")
    .map((g) => ({ id: g.id, symbol: g.grid.config.symbol, status: gridPhase(state, g), totalUsd: g.pnl?.totalUsd ?? null }))
    .sort((a, b) => {
      const ua = URGENT.includes(a.status) ? URGENT.indexOf(a.status) : URGENT.length;
      const ub = URGENT.includes(b.status) ? URGENT.indexOf(b.status) : URGENT.length;
      return ua - ub || a.symbol.localeCompare(b.symbol);
    });
}
