import { describe, expect, it } from "vitest";
import type { Alert, BotState, LiveGrid } from "../../web/src/lib/api.js";
import { accountTotals, available, gridFor, gridPhase, stripChips } from "../../web/src/lib/gridsView.js";

const MARGIN = { longLots: 0, shortLots: 0, initialMarginUsd: 4, positionMaintenanceUsd: 0, requiredMarginUsd: 5, requiredSide: "long" as const, requiredPriceUsd: 70, budgetLeftUsd: 90, liqDown: 50, liqUp: 95, leverage: 2 };
const PNL = { matchedUsd: 1, feesUsd: 0.1, fundingUsd: 0, floatingUsd: 0, totalUsd: 0.9, positionLots: 0 };
function grid(id: number, symbol: string, status: LiveGrid["grid"]["status"], over: Partial<LiveGrid> = {}, budget = 100): LiveGrid {
  return {
    id,
    grid: { config: { symbol, lower: 1, upper: 2, levels: 10, usdPerOrder: 10, marginBudgetUsd: budget }, market: { tickSize: 100, baseLotsDecimals: 2 }, levelTicks: [], sizeLots: 1, e0: 0, e: 0, resting: {}, roundTrips: 0, spreadUsd: 0, status, haltReason: null, haltKind: null, traderId: null, startedAt: 0, basePositionLots: 0, fills: [] },
    pnl: PNL,
    margin: MARGIN,
    view: { midTicks: null, positionLots: null, collateralUsd: null, at: null },
    log: [],
    ...over,
  };
}
const alert = (gridId: number, kind: Alert["kind"]): Alert => ({ id: `${kind}:${gridId}`, kind, message: "m", at: null, dismissible: false, gridId });
function state(grids: LiveGrid[], alerts: Alert[] = []): BotState {
  return { account: { vault: "v", trader: "t", collateralUsd: 1000, allocatedUsd: 300, freeUsd: 700, initialMarginUsd: 8, equityUsd: 1000, cancelMarginUsd: 6, maintenanceMarginUsd: 4, at: 1 }, grids, alerts, live: { stream: "live", streamSince: 0, trades: {}, rpcProjected30dUsd: null }, bookCheckSeconds: 30, maxGrids: 5 };
}

describe("gridFor", () => {
  it("picks the market's grid", () => {
    const s = state([grid(1, "SOL", "running"), grid(2, "BTC", "running")]);
    expect(gridFor(s, "BTC")?.id).toBe(2);
    expect(gridFor(s, "ETH")).toBeNull();
    expect(gridFor(null, "SOL")).toBeNull();
  });

  it("returns the halted grid of a market and never a stopped one", () => {
    expect(gridFor(state([grid(3, "SOL", "halted")]), "SOL")?.id).toBe(3);
    expect(gridFor(state([grid(4, "SOL", "stopped")]), "SOL")).toBeNull();
    expect(gridFor(state([grid(4, "SOL", "stopped"), grid(5, "SOL", "starting")]), "SOL")?.id).toBe(5);
  });
});

describe("accountTotals", () => {
  it("sums P&L and budget left over the grids", () => {
    const s = state([grid(1, "SOL", "running", {}, 100), grid(2, "BTC", "halted", { pnl: { ...PNL, totalUsd: -2.5 }, margin: { ...MARGIN, budgetLeftUsd: 10 } }, 200)]);
    const t = accountTotals(s);
    expect(t.totalPnlUsd).toBeCloseTo(0.9 - 2.5, 9);
    expect(t.budgetLeftUsd).toBeCloseTo(100, 9);
  });

  it("a total is unknown (null) while any grid lacks its figure: never a partial sum shown as the total", () => {
    const t = accountTotals(state([grid(1, "SOL", "running"), grid(2, "BTC", "running", { pnl: null, margin: null, note: "resuming" })]));
    expect(t).toEqual({ totalPnlUsd: null, budgetLeftUsd: null });
    // only the margin missing: the P&L total still stands
    expect(accountTotals(state([grid(1, "SOL", "running"), grid(2, "BTC", "running", { margin: null })]))).toEqual({ totalPnlUsd: 1.8, budgetLeftUsd: null });
    // no grids: nothing made or lost
    expect(accountTotals(state([]))).toEqual({ totalPnlUsd: 0, budgetLeftUsd: 0 });
  });
});

describe("gridPhase", () => {
  it("reads the bot's note: resume-failed is failed, resuming is resuming, view-error stays running", () => {
    expect(gridPhase(grid(1, "SOL", "running"))).toBe("running");
    expect(gridPhase(grid(1, "SOL", "running", { pnl: null, margin: null, note: "resuming" }))).toBe("resuming");
    expect(gridPhase(grid(1, "SOL", "running", { pnl: null, margin: null, note: "resume-failed" }))).toBe("failed");
    expect(gridPhase(grid(1, "SOL", "running", { pnl: null, margin: null, note: "view-error" }))).toBe("running");
    // no P&L and no note is not "resuming": the bot says so itself when it is
    expect(gridPhase(grid(1, "SOL", "running", { pnl: null, margin: null }))).toBe("running");
    expect(gridPhase(grid(1, "SOL", "halted", { note: "resuming" }))).toBe("halted");
    expect(gridPhase(grid(1, "SOL", "starting"))).toBe("starting");
  });
});

describe("available (the setup form's free collateral)", () => {
  const NOW = 10_000_000;
  const acct = (at: number | null, freeUsd: number | null = 299.5) => ({ vault: "v", trader: "t", collateralUsd: freeUsd === null ? null : 1000, allocatedUsd: 700.5, freeUsd, initialMarginUsd: 0, equityUsd: freeUsd === null ? null : 1000, cancelMarginUsd: 0, maintenanceMarginUsd: 0, at });

  it("a fresh figure (under two book checks old) blocks an investment above it, with the reason", () => {
    expect(available(300, acct(NOW - 59_000), 30, NOW)).toEqual({ text: "$299.50", fresh: true, problem: "Investment is more than the $299.50 that is free. $700.50 of the account's $1,000.00 equity is set aside for the running grids." });
    expect(available(200, acct(NOW - 59_000), 30, NOW)).toEqual({ text: "$299.50", fresh: true, problem: null });
  });

  it("an old figure is shown with its age and blocks nothing: the bot reads the vault again at Start", () => {
    expect(available(300, acct(NOW - 12 * 60_000), 30, NOW)).toEqual({ text: "$299.50 · 12 min ago", fresh: false, problem: null });
    expect(available(300, acct(NOW - 61_000), 30, NOW).text).toBe("$299.50 · 1 min ago");
  });

  it("no figure yet shows -- and blocks nothing", () => {
    expect(available(300, acct(null, null), 30, NOW)).toEqual({ text: "--", fresh: false, problem: null });
    expect(available(300, null, 30, NOW)).toEqual({ text: "--", fresh: false, problem: null });
  });
});

describe("stripChips", () => {
  it("puts halted and failed grids first, then the others by market", () => {
    const s = state([grid(1, "SOL", "running"), grid(2, "BTC", "running"), grid(3, "ETH", "halted"), grid(4, "AAPL", "running", { pnl: null, margin: null, note: "resume-failed" })], [alert(4, "resume-failed")]);
    expect(stripChips(s).map((c) => [c.symbol, c.status])).toEqual([
      ["AAPL", "failed"],
      ["ETH", "halted"],
      ["BTC", "running"],
      ["SOL", "running"],
    ]);
  });

  it("gives a null total when the grid has no P&L, for the page to show --", () => {
    const [chip] = stripChips(state([grid(7, "SOL", "running", { pnl: null, margin: null, note: "resuming" })]));
    expect(chip).toEqual({ id: 7, symbol: "SOL", status: "resuming", totalUsd: null });
    expect(stripChips(state([grid(8, "BTC", "running")]))[0]!.totalUsd).toBe(0.9);
  });
});
