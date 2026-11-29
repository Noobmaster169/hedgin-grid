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
