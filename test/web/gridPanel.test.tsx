// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { GridPanel } from "../../web/src/components/GridPanel.js";
import type { BotState, LiveGrid } from "../../web/src/lib/api.js";
import { gridPhase } from "../../web/src/lib/gridsView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MARGIN = { longLots: 0, shortLots: 0, initialMarginUsd: 4, positionMaintenanceUsd: 0, requiredMarginUsd: 5, requiredSide: "long" as const, requiredPriceUsd: 70, budgetLeftUsd: 90, liqDown: 50, liqUp: 95, leverage: 2 };
const PNL = { matchedUsd: 1, feesUsd: 0.1, fundingUsd: 0, floatingUsd: 0, totalUsd: 0.9, positionLots: 0 };
function grid(status: LiveGrid["grid"]["status"], over: Partial<LiveGrid> = {}): LiveGrid {
  return {
    id: 7,
    grid: { config: { symbol: "SOL", lower: 69, upper: 72, levels: 10, usdPerOrder: 50, marginBudgetUsd: 100 }, market: { tickSize: 100, baseLotsDecimals: 2 }, levelTicks: [], sizeLots: 70, e0: 5, e: 5, resting: {}, roundTrips: 0, spreadUsd: 0, status, haltReason: null, haltKind: null, traderId: 1, startedAt: 0, basePositionLots: 0, fills: [] },
    pnl: PNL,
    margin: MARGIN,
    view: { midTicks: null, positionLots: 0, collateralUsd: null, at: null },
    log: [],
    ...over,
  };
}
const state = (g: LiveGrid): BotState => ({ account: { vault: "v", trader: "t", collateralUsd: 1000, allocatedUsd: 100, freeUsd: 900, initialMarginUsd: 4, equityUsd: 1000, cancelMarginUsd: 3, maintenanceMarginUsd: 2, at: 0 }, grids: [g], alerts: [], live: { stream: "live", streamSince: 0, trades: {}, rpcProjected30dUsd: null }, bookCheckSeconds: 30, maxGrids: 5 });

async function render(g: LiveGrid): Promise<{ text: string; buttons: string[]; done(): Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const form = { lower: 69, upper: 72, levels: 10, investment: 100, leverage: 5, stopBelow: Number.NaN, stopAbove: Number.NaN };
  await act(async () => root.render(<GridPanel state={state(g)} g={g} phase={gridPhase(g)} symbol="SOL" market={undefined} mark={70} form={form} setForm={() => {}} est={null} open={() => {}} refresh={() => {}} />));
  return { text: host.textContent ?? "", buttons: [...host.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? ""), done: async () => act(async () => root.unmount()) };
}

describe("GridPanel: Stop is there for every running grid", () => {
  it("a running grid whose numbers could not be computed keeps its panel, shows -- and has Stop", async () => {
    const v = await render(grid("running", { pnl: null, margin: null, note: "view-error" }));
    expect(v.buttons).toContain("Stop");
    expect(v.text).toContain("The bot could not work out this grid's numbers just now (see its log). The grid itself keeps running.");
    expect(v.text).not.toContain("Resuming");
    expect(v.text).toContain("--");
    expect(v.text).not.toMatch(/NaN|undefined|null/);
    await v.done();
  });

  it("a running grid still resuming after a restart says so and has Stop (the bot answers if it is too early)", async () => {
    const v = await render(grid("running", { pnl: null, margin: null, note: "resuming" }));
    expect(v.buttons).toContain("Stop");
    expect(v.text).toContain("Resuming…");
    await v.done();
  });

  it("a grid placing its first orders has no Stop yet; a grid that could not be loaded offers Stop (try again) and Close position", async () => {
    const starting = await render(grid("starting"));
    expect(starting.buttons).not.toContain("Stop");
    await starting.done();
    const failed = await render(grid("running", { pnl: null, margin: null, note: "resume-failed" }));
    expect(failed.buttons).toEqual(expect.arrayContaining(["Stop (try again)", "Close position"]));
    await failed.done();
  });
});

describe("GridPanel: modes", () => {
  const EST = { usdPerOrder: 50, spacing: 0.3, sizeBase: 0.71, buyOrders: 6, sellOrders: 4, profitPerTrip: 0.1, pctPerTripMin: 0.003, pctPerTripMax: 0.004, liqDown: 40, liqUp: null, liqInsideRange: false, initialMarginUsd: 5, requiredMarginUsd: 6, maxLongBase: 7.1, maxShortBase: 0, maxLongUsd: 497, maxShortUsd: 0, leverageUsed: 5, opening: { side: "buy" as const, base: 2.84, usd: 198.8 } };
  const MKT = { symbol: "SOL", tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, maxLeverage: 25, maintenanceFraction: 0.02 };
  async function setup(mode: "neutral" | "long" | "short" | undefined, est: typeof EST | (Omit<typeof EST, "opening"> & { opening: null })) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const forms: unknown[] = [];
    const form = { lower: 69, upper: 72, levels: 10, investment: 100, leverage: 5, stopBelow: Number.NaN, stopAbove: Number.NaN, ...(mode ? { mode } : {}) };
    const st = { ...state(grid("running")), grids: [], openMaxTicks: 3 } as BotState;
    await act(async () => root.render(<GridPanel state={st} g={null} phase={null} symbol="SOL" market={MKT} mark={70} form={form} setForm={(f) => void forms.push(f)} est={est} open={() => {}} refresh={() => {}} />));
    const button = (t: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === t)!;
    return { host, forms, button, done: async () => act(async () => root.unmount()) };
  }

  it("the setup form has a Neutral · Long · Short switch, Neutral by default", async () => {
    const v = await setup(undefined, { ...EST, opening: null });
    for (const t of ["Neutral", "Long", "Short"]) expect(v.button(t)).toBeTruthy();
    expect(v.button("Neutral").getAttribute("aria-pressed")).toBe("true");
    await act(async () => v.button("Long").click());
    expect(v.forms.at(-1)).toMatchObject({ mode: "long" });
    await v.done();
  });

  it("the confirm dialog shows the opening order of a long grid, and None for a neutral one", async () => {
    const v = await setup("long", EST);
    await act(async () => v.button("Create").click());
    expect(document.body.textContent).toContain("Opening order");
    expect(document.body.textContent).toContain("Buy 2.84 SOL now at ≤ best ask + 3 ticks (≈ $198.80)");
    expect(document.body.textContent).toContain("SOL-PERP · Long");
    await v.done();
    document.body.innerHTML = "";
    const n = await setup("neutral", { ...EST, opening: null });
    await act(async () => n.button("Create").click());
    expect(document.body.textContent).toMatch(/Opening order\s*None/);
    await n.done();
    document.body.innerHTML = "";
  });

  it("a running grid's badge shows its mode; a grid with none is Neutral", async () => {
    const long = await render(grid("running", { grid: { ...grid("running").grid, config: { ...grid("running").grid.config, mode: "long" } } }));
    expect(long.text).toContain("Long");
    expect(long.text).not.toContain("Neutral");
    await long.done();
    const plain = await render(grid("running"));
    expect(plain.text).toContain("Neutral");
    await plain.done();
  });
});
