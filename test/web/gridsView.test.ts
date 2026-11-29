import { describe, expect, it } from "vitest";
import type { Alert, BotState, LiveGrid } from "../../web/src/lib/api.js";
import { accountTotals, gridFor, gridPhase, stripChips } from "../../web/src/lib/gridsView.js";

const MARGIN = { longLots: 0, shortLots: 0, initialMarginUsd: 4, requiredMarginUsd: 5, requiredSide: "long" as const, requiredPriceUsd: 70, budgetLeftUsd: 90, liqDown: 50, liqUp: 95, leverage: 2 };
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
  return { account: { vault: "v", trader: "t", collateralUsd: 1000, allocatedUsd: 300, freeUsd: 700, initialMarginUsd: 8, at: 1 }, grids, alerts, live: { stream: "live", streamSince: 0, trades: {}, rpcProjected30dUsd: null }, bookCheckSeconds: 30, maxGrids: 5 };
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
  it("sums P&L, budgets and budget left over the grids", () => {
    const s = state([grid(1, "SOL", "running", {}, 100), grid(2, "BTC", "halted", { pnl: { ...PNL, totalUsd: -2.5 }, margin: { ...MARGIN, budgetLeftUsd: 10 } }, 200)]);
    const t = accountTotals(s);
    expect(t.totalPnlUsd).toBeCloseTo(0.9 - 2.5, 9);
    expect(t.budgetsUsd).toBe(300);
    expect(t.budgetLeftUsd).toBeCloseTo(100, 9);
  });

  it("ignores a grid with no P&L or margin yet (still resuming)", () => {
    const t = accountTotals(state([grid(1, "SOL", "running"), grid(2, "BTC", "running", { pnl: null, margin: null })]));
    expect(t.totalPnlUsd).toBeCloseTo(0.9, 9);
    expect(t.budgetLeftUsd).toBe(90);
    expect(accountTotals(state([]))).toEqual({ totalPnlUsd: 0, budgetsUsd: 0, budgetLeftUsd: 0 });
  });
});

describe("gridPhase", () => {
  it("tells a failed resume (its alert) and a resume in progress (no P&L, no margin) from the grid's own status", () => {
    expect(gridPhase(state([]), grid(1, "SOL", "running"))).toBe("running");
    expect(gridPhase(state([]), grid(1, "SOL", "running", { pnl: null, margin: null }))).toBe("resuming");
    expect(gridPhase(state([], [alert(1, "resume-failed")]), grid(1, "SOL", "running", { pnl: null, margin: null }))).toBe("failed");
    expect(gridPhase(state([], [alert(2, "resume-failed")]), grid(1, "SOL", "halted", { pnl: null, margin: null }))).toBe("halted");
    expect(gridPhase(state([]), grid(1, "SOL", "starting"))).toBe("starting");
  });
});

describe("stripChips", () => {
  it("puts halted and failed grids first, then the others by market", () => {
    const s = state([grid(1, "SOL", "running"), grid(2, "BTC", "running"), grid(3, "ETH", "halted"), grid(4, "AAPL", "running", { pnl: null, margin: null })], [alert(4, "resume-failed")]);
    expect(stripChips(s).map((c) => [c.symbol, c.status])).toEqual([
      ["AAPL", "failed"],
      ["ETH", "halted"],
      ["BTC", "running"],
      ["SOL", "running"],
    ]);
  });

  it("gives a null total when the grid has no P&L, for the page to show --", () => {
    const [chip] = stripChips(state([grid(7, "SOL", "running", { pnl: null, margin: null })]));
    expect(chip).toEqual({ id: 7, symbol: "SOL", status: "resuming", totalUsd: null });
    expect(stripChips(state([grid(8, "BTC", "running")]))[0]!.totalUsd).toBe(0.9);
  });
});
