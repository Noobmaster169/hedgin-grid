// What the page shows of the bot's grids, read from the state push (pure). No margin or P&L is worked out here:
// every figure is the bot's own (src/margin.ts, src/grid.ts); this only picks, orders and adds them up.
import type { BotState, LiveGrid } from "./api.js";
import { fundsProblem } from "./estimates.js";
import { usd } from "./format.js";
import { OUTSIDE_UNPRICED } from "./wording.js";

/** The live or halted grid of a market (one per market), never a stopped one. */
export function gridFor(state: BotState | null, symbol: string): LiveGrid | null {
  return state?.grids.find((g) => g.grid.config.symbol === symbol && g.grid.status !== "stopped") ?? null;
}

/**
 * How the page should show a grid, from the bot's own `note` and status:
 * - `failed`: its resume after a restart failed (`note: "resume-failed"`): unmanaged;
 * - `halted`: its own status;
 * - `resuming`: its resume after a restart waits or runs (`note: "resuming"`);
 * - otherwise its own status. A `view-error` grid stays `running`: the panel shows "--" for its numbers.
 */
export type GridPhase = "failed" | "resuming" | LiveGrid["grid"]["status"];
export function gridPhase(g: LiveGrid): GridPhase {
  if (g.note === "resume-failed") return "failed";
  if (g.grid.status === "halted" || g.grid.status === "stopped") return g.grid.status;
  if (g.note === "resuming") return "resuming";
  return g.grid.status;
}

/**
 * The account's grids together: total P&L and the sum of budget left. Null when any live or halted grid has
 * no figure for it yet (resuming, not loaded, numbers not computed): a partial sum is never shown as a total.
 */
export function accountTotals(state: BotState): { totalPnlUsd: number | null; budgetLeftUsd: number | null } {
  let totalPnlUsd: number | null = 0;
  let budgetLeftUsd: number | null = 0;
  for (const g of state.grids) {
    if (g.grid.status === "stopped") continue;
    totalPnlUsd = totalPnlUsd !== null && g.pnl && Number.isFinite(g.pnl.totalUsd) ? totalPnlUsd + g.pnl.totalUsd : null;
    budgetLeftUsd = budgetLeftUsd !== null && g.margin && Number.isFinite(g.margin.budgetLeftUsd) ? budgetLeftUsd + g.margin.budgetLeftUsd : null;
  }
  return { totalPnlUsd, budgetLeftUsd };
}

/**
 * Whether the bot's account figures are fresh: read under two book-check intervals ago. `ageMs`: how old the read
 * is (null before the first). The one rule the setup form and the header use.
 */
export function accountFresh(account: Pick<BotState["account"], "at"> | null, bookCheckSeconds: number, now: number): { fresh: boolean; ageMs: number | null; age: string | null } {
  if (!account || account.at === null) return { fresh: false, ageMs: null, age: null };
  const ageMs = Math.max(0, now - account.at);
  return { fresh: ageMs <= 2 * bookCheckSeconds * 1000, ageMs, age: ago(ageMs) };
}

/** Some position outside the grids has no price: the bot's equity and free are not known (`OUTSIDE_UNPRICED`). */
export function outsideUnpriced(account: BotState["account"] | null): boolean {
  return account?.outside?.some((o) => !o.priced) ?? false;
}

/**
 * The setup form's Available: the account's equity no grid's budget and no other position's margin holds (a halted
 * grid's included), and whether Create may be blocked on it. The figure is fresh while its read is under two
 * book-check intervals old (`accountFresh`): then an investment above it blocks Create. Older (or none yet) it is
 * shown with its age and blocks nothing: the bot reads the vault again at Start and checks. While a position outside
 * the grids cannot be valued it is `--` with `note` saying so, and blocks nothing: the bot refuses with its reason.
 */
export function available(investment: number, account: BotState["account"] | null, bookCheckSeconds: number, now: number): { text: string; fresh: boolean; problem: string | null; note?: string } {
  if (outsideUnpriced(account)) return { text: "--", fresh: false, problem: null, note: OUTSIDE_UNPRICED };
  if (!account || account.freeUsd === null || account.equityUsd === null || account.at === null) return { text: "--", fresh: false, problem: null };
  const f = accountFresh(account, bookCheckSeconds, now);
  if (f.fresh) return { text: usd(account.freeUsd), fresh: true, problem: fundsProblem(investment, account) };
  return { text: `${usd(account.freeUsd)} · ${f.age}`, fresh: false, problem: null };
}

/** "40 s ago", "12 min ago", "3 h ago", "2 d ago". */
function ago(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86_400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86_400)} d ago`;
}

export interface StripChip { id: number; symbol: string; status: GridPhase; totalUsd: number | null }
const URGENT: GridPhase[] = ["failed", "halted"];

/** One chip per live or halted grid: those needing attention (failed, halted) first, then by market. */
export function stripChips(state: BotState): StripChip[] {
  return state.grids
    .filter((g) => g.grid.status !== "stopped")
    .map((g) => ({ id: g.id, symbol: g.grid.config.symbol, status: gridPhase(g), totalUsd: g.pnl?.totalUsd ?? null }))
    .sort((a, b) => {
      const ua = URGENT.includes(a.status) ? URGENT.indexOf(a.status) : URGENT.length;
      const ub = URGENT.includes(b.status) ? URGENT.indexOf(b.status) : URGENT.length;
      return ua - ub || a.symbol.localeCompare(b.symbol);
    });
}
