import { describe, expect, it } from "vitest";
import { compareWithPhoenix } from "../src/checkMargin.js";

// The bot's /api/state (only what the check reads) and Phoenix's trader view, both as JSON.
const state = (over: { account?: Record<string, unknown>; grids?: unknown[] } = {}) => ({
  account: { vault: "V", trader: "T", collateralUsd: 1000, equityUsd: 1012.5, initialMarginUsd: 47.8, maintenanceMarginUsd: 23.9, cancelMarginUsd: 35.85, allocatedUsd: 512.5, freeUsd: 500, ...over.account },
  grids: over.grids ?? [{ id: 1, grid: { config: { symbol: "SOL" }, status: "running" }, margin: { initialMarginUsd: 47.8 } }],
});
const ui = (v: string) => ({ ui: v });
const sol = { symbol: "SOL", positionSize: ui("2.77"), initialMargin: ui("47.80"), maintenanceMargin: ui("23.90"), limitOrderMargin: ui("39.83"), unrealizedPnl: ui("12.50"), discountedUnrealizedPnl: ui("12.50"), liquidationPrice: ui("") };
const phoenix = (over: Record<string, unknown> = {}) => ({
  collateralBalance: ui("1000.01"),
  effectiveCollateral: ui("1000.01"),
  portfolioValue: ui("1012.40"),
  initialMargin: ui("47.85"),
  maintenanceMargin: ui("23.92"),
  cancelMargin: ui("35.88"),
  unrealizedPnl: ui("12.50"),
  discountedUnrealizedPnl: ui("12.50"),
  positions: [sol],
  ...over,
});
const row = (r: ReturnType<typeof compareWithPhoenix>, what: string) => {
  const x = r.rows.find((y) => y.what === what);
  if (!x) throw new Error(`no row ${what}: ${r.rows.map((y) => y.what).join(", ")}`);
  return x;
};

describe("compareWithPhoenix", () => {
  it("every figure within tolerance: ok, one row each", () => {
    const r = compareWithPhoenix(state(), phoenix());
    expect(r.ok).toBe(true);
    expect(r.rows.map((x) => x.what)).toEqual(["Collateral", "Equity", "Initial margin", "Maintenance margin", "Cancel margin", "SOL initial margin", "Phoenix unrealised P&L vs discounted", "Phoenix effective collateral"]);
    expect(r.rows.every((x) => x.ok)).toBe(true);
    expect(row(r, "Collateral")).toMatchObject({ bot: 1000, phoenix: 1000.01, ok: true });
    expect(row(r, "Initial margin").diffPct).toBeCloseTo(((47.8 - 47.85) / 47.85) * 100, 9);
    expect(row(r, "Equity").note).toContain("the bot counts only your grids' markets");
  });

  it("initial margin 5% off: not ok, and that row is the one that fails", () => {
    const r = compareWithPhoenix(state({ account: { initialMarginUsd: 52.0 } }), phoenix({ initialMargin: ui("49.50") }));
    expect(r.ok).toBe(false);
    expect(r.rows.filter((x) => !x.ok).map((x) => x.what)).toEqual(["Initial margin"]);
    expect(row(r, "Initial margin").diffPct).toBeCloseTo(((52 - 49.5) / 49.5) * 100, 9);
  });

  it("within the dollar floor though over the percentage: ok (a small account)", () => {
    // $0.40 apart on $2: 20%, but under the $0.50 floor
    const r = compareWithPhoenix(state({ account: { initialMarginUsd: 2.4, maintenanceMarginUsd: 1.2, cancelMarginUsd: 1.8 }, grids: [{ id: 1, grid: { config: { symbol: "SOL" }, status: "running" }, margin: { initialMarginUsd: 2.4 } }] }), phoenix({ initialMargin: ui("2"), maintenanceMargin: ui("1"), cancelMargin: ui("1.5"), positions: [{ ...sol, initialMargin: ui("2") }] }));
    expect(row(r, "Initial margin").ok).toBe(true);
    expect(r.ok).toBe(true);
  });

  it("collateral is held to 0.5% or 5 cents", () => {
    expect(row(compareWithPhoenix(state(), phoenix({ collateralBalance: ui("1000.04") })), "Collateral").ok).toBe(true);
    expect(row(compareWithPhoenix(state(), phoenix({ collateralBalance: ui("1006") })), "Collateral").ok).toBe(false);
    expect(row(compareWithPhoenix(state({ account: { collateralUsd: 4 } }), phoenix({ collateralBalance: ui("4.1") })), "Collateral").ok).toBe(false);
  });

  it("a position on a market with no grid: the equity and account margin rows are informational and ok, collateral and the grid's own row still count", () => {
    const btc = { symbol: "BTC", positionSize: ui("0.01"), initialMargin: ui("20"), maintenanceMargin: ui("10"), limitOrderMargin: ui("0"), unrealizedPnl: ui("-30"), discountedUnrealizedPnl: ui("-30"), liquidationPrice: ui("1000") };
    const r = compareWithPhoenix(state(), phoenix({ portfolioValue: ui("982.40"), initialMargin: ui("67.85"), maintenanceMargin: ui("33.92"), cancelMargin: ui("50.88"), positions: [sol, btc] }));
    expect(r.ok).toBe(true);
    for (const what of ["Equity", "Initial margin", "Maintenance margin", "Cancel margin"]) {
      expect(row(r, what)).toMatchObject({ ok: true, informational: true });
      expect(row(r, what).note).toContain("BTC");
    }
    expect(row(r, "Collateral").informational).toBe(false);
    expect(row(r, "SOL initial margin").informational).toBe(false);
    // the collateral still fails on its own
    expect(compareWithPhoenix(state(), phoenix({ collateralBalance: ui("900"), positions: [sol, btc] })).ok).toBe(false);
  });

  it("a market with no grid and no position (an empty entry) does not make the rows informational", () => {
    const flat = { symbol: "ETH", positionSize: ui(""), initialMargin: ui("0"), maintenanceMargin: ui("0"), limitOrderMargin: ui("0"), unrealizedPnl: ui("0"), discountedUnrealizedPnl: ui("0"), liquidationPrice: ui("") };
    const r = compareWithPhoenix(state({ account: { initialMarginUsd: 60 } }), phoenix({ positions: [sol, flat] }));
    expect(row(r, "Initial margin")).toMatchObject({ ok: false, informational: false });
  });

  it("resting orders on a market with no grid make the rows informational too", () => {
    const orders = { symbol: "ETH", positionSize: ui(""), initialMargin: ui("0"), maintenanceMargin: ui("0"), limitOrderMargin: ui("15"), unrealizedPnl: ui("0"), discountedUnrealizedPnl: ui("0"), liquidationPrice: ui("") };
    const r = compareWithPhoenix(state(), phoenix({ initialMargin: ui("62.85"), positions: [sol, orders] }));
    expect(row(r, "Initial margin")).toMatchObject({ ok: true, informational: true });
  });

  it("a missing Phoenix field: that row fails, named, with phoenix null", () => {
    const { cancelMargin: _, ...rest } = phoenix();
    const r = compareWithPhoenix(state(), rest);
    expect(r.ok).toBe(false);
    expect(r.rows.filter((x) => !x.ok).map((x) => x.what)).toEqual(["Cancel margin"]);
    expect(row(r, "Cancel margin")).toMatchObject({ phoenix: null, diffPct: null });
  });

  it("an unparsable Phoenix field fails its row the same way", () => {
    const r = compareWithPhoenix(state(), phoenix({ collateralBalance: ui("n/a") }));
    expect(row(r, "Collateral")).toMatchObject({ phoenix: null, ok: false });
  });

  it("a missing bot figure (before the first account read): that row fails with bot null", () => {
    const r = compareWithPhoenix(state({ account: { equityUsd: null } }), phoenix());
    expect(row(r, "Equity")).toMatchObject({ bot: null, ok: false });
    expect(r.ok).toBe(false);
  });

  it("a grid's initial margin off by more than 3%: that market's row fails", () => {
    const r = compareWithPhoenix(state(), phoenix({ positions: [{ ...sol, initialMargin: ui("40") }] }));
    expect(r.rows.filter((x) => !x.ok).map((x) => x.what)).toEqual(["SOL initial margin"]);
  });

  it("a grid's market missing from Phoenix's positions is read as no margin there, so a grid with margin fails", () => {
    const r = compareWithPhoenix(state(), phoenix({ positions: [] }));
    expect(row(r, "SOL initial margin")).toMatchObject({ bot: 47.8, phoenix: 0, ok: false });
    expect(row(r, "SOL initial margin").note).toContain("no entry");
  });

  it("a grid row says when Phoenix's position margin plus its limit-order margin is what matches", () => {
    const r = compareWithPhoenix(state(), phoenix({ positions: [{ ...sol, initialMargin: ui("7.97"), limitOrderMargin: ui("39.83") }] }));
    expect(row(r, "SOL initial margin").ok).toBe(false);
    expect(row(r, "SOL initial margin").note).toContain("limit-order margin");
  });

  it("one row per live or halted grid, none for a stopped one", () => {
    const grids = [
      { id: 1, grid: { config: { symbol: "SOL" }, status: "running" }, margin: { initialMarginUsd: 47.8 } },
      { id: 2, grid: { config: { symbol: "BTC" }, status: "halted" }, margin: { initialMarginUsd: 0 } },
      { id: 3, grid: { config: { symbol: "ETH" }, status: "stopped" }, margin: { initialMarginUsd: 0 } },
    ];
    const r = compareWithPhoenix(state({ grids }), phoenix());
    expect(r.rows.filter((x) => x.what.endsWith(" initial margin") && x.what !== "Initial margin").map((x) => x.what)).toEqual(["SOL initial margin", "BTC initial margin"]);
    expect(row(r, "BTC initial margin")).toMatchObject({ bot: 0, phoenix: 0, ok: true });
  });

  it("a grid with no margin in the push (its view failed): its row fails with bot null", () => {
    const r = compareWithPhoenix(state({ grids: [{ id: 1, grid: { config: { symbol: "SOL" }, status: "running" }, margin: null }] }), phoenix());
    expect(row(r, "SOL initial margin")).toMatchObject({ bot: null, ok: false });
  });

  it("the two informational rows never fail, whatever they hold", () => {
    const r = compareWithPhoenix(state(), phoenix({ unrealizedPnl: ui("50"), discountedUnrealizedPnl: ui("45"), effectiveCollateral: undefined }));
    const pnl = row(r, "Phoenix unrealised P&L vs discounted");
    expect(pnl).toMatchObject({ bot: 50, phoenix: 45, ok: true, informational: true });
    expect(pnl.note).toContain("if these differ, Phoenix margins against a discounted profit and the bot's equity is a little high while in profit");
    expect(row(r, "Phoenix effective collateral")).toMatchObject({ bot: 1000.01, phoenix: null, ok: true, informational: true });
    expect(r.ok).toBe(true);
  });

  it("reads anything at all without throwing: every checked row fails", () => {
    const r = compareWithPhoenix(null, "nonsense");
    expect(r.ok).toBe(false);
    expect(row(r, "Collateral")).toMatchObject({ bot: null, phoenix: null, ok: false });
  });
});
