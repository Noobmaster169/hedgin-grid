import { describe, expect, it } from "vitest";
import { type ApiSources, PAGE, apiDeps, botState } from "../src/api.js";
import { Alerts } from "../src/alerts.js";
import type { GridConfig } from "../src/grid.js";
import { accountMargin, gridMargin } from "../src/margin.js";
import { CFG, T } from "./fakeExchange.js";
import { BTC, ETH, SOL, flush, setup } from "./fakeChain.js";
import { type GridView } from "../src/manager.js";
import { SUMMARY_FIELDS } from "../src/store/store.js";
import type { FillRecord } from "../src/grid.js";

const cfg = (symbol: string, over: Partial<GridConfig> = {}): GridConfig => ({ ...CFG, symbol, ...over });

async function api() {
  const h = await setup();
  const alerts = new Alerts(h.store, h.accountId, () => undefined);
  const src: ApiSources = { manager: h.mgr, store: h.store, accountId: h.accountId, account: h.account, hub: h.hub, alerts, vault: "V", trader: "TR", bookCheckSeconds: 300, maxGrids: 5, now: () => 0 };
  return { ...h, src, deps: apiDeps(src), alertsOf: alerts };
}

describe("the API's sources", () => {
  it("the state push has exactly the account, the grids, the alerts, the live feed and two settings", async () => {
    const { src, mgr } = await api();
    expect(Object.keys(botState(src)).sort()).toEqual(["account", "alerts", "bookCheckSeconds", "grids", "live", "maxGrids", "openMaxTicks"]);
    // before anything was read: no collateral, nothing allocated
    expect(botState(src).account).toEqual({ vault: "V", trader: "TR", collateralUsd: null, allocatedUsd: 0, freeUsd: null, initialMarginUsd: 0, equityUsd: null, cancelMarginUsd: 0, maintenanceMarginUsd: 0, outsideMarginUsd: 0, outside: [], at: null });
    await mgr.start(cfg("SOL"));
    const s = botState(src) as unknown as Record<string, unknown>;
    for (const old of ["grid", "pnl", "view", "fills", "vault", "trader", "sync", "markTicks", "id", "tradesSymbol"]) expect(s).not.toHaveProperty(old);
    expect(Object.keys(s.live as object).sort()).toEqual(["rpcProjected30dUsd", "stream", "streamSince", "trades"]);
    expect(s).toMatchObject({ bookCheckSeconds: 300, maxGrids: 5, openMaxTicks: 3 });
    mgr.close();
  });

  it("the state push lists every live and halted grid with its P&L, margin, view and log, and the account's totals", async () => {
    const { src, mgr, chain } = await api();
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    const btc = (await mgr.start(cfg("BTC", { marginBudgetUsd: 700 }))) as { id: number };
    // BTC halts: a stray position on its market, found by the next check
    chain.move("BTC", 5);
    mgr.connected();
    await flush();
    const s = botState(src);
    expect(s.grids.map((g) => [g.id, g.grid.config.symbol, g.grid.status])).toEqual([[sol.id, "SOL", "running"], [btc.id, "BTC", "halted"]]);
    for (const g of s.grids) expect(Object.keys(g).sort()).toEqual(["grid", "id", "log", "margin", "pnl", "view"]);
    const [a, b] = s.grids;
    expect(a!.margin).toEqual(gridMargin({ ...a!.grid, appliedSeqs: [] }, T(100), 1000));
    expect(b!.margin).toEqual(gridMargin({ ...b!.grid, appliedSeqs: [] }, T(100), 700));
    expect(a!.log.length).toBeGreaterThan(0);
    expect(s.alerts.map((x) => [x.kind, x.gridId])).toEqual([["halt", btc.id]]);
    const im = a!.margin!.initialMarginUsd + b!.margin!.initialMarginUsd;
    const floating = s.grids.reduce((x, g) => x + g.pnl!.floatingUsd, 0);
    expect(s.account).toEqual({ vault: "V", trader: "TR", collateralUsd: 3000, allocatedUsd: mgr.allocated(), freeUsd: 3000 - mgr.allocated(), initialMarginUsd: im, equityUsd: 3000 + floating, cancelMarginUsd: 0.75 * im, maintenanceMarginUsd: 0.5 * im, outsideMarginUsd: 0, outside: [], at: expect.any(Number) });
    expect(s.account.allocatedUsd).toBeGreaterThan(0);
    // the account's totals are margin.ts's, over the grids pushed at their marks
    const views = mgr.live();
    const { outsideUnpriced, ...totals } = accountMargin(views.map((v) => ({ g: v.state, priceTicks: v.markTicks, position: { lots: 0, virtualQuoteUsd: 0 } })), 3000);
    expect(outsideUnpriced).toEqual([]);
    expect(s.account).toMatchObject(totals);
    mgr.close();
  });

  it("a position outside the grids is in the push: priced, its margin is set aside; with no price, equity and free are null", async () => {
    const h = await setup({ markets: () => [SOL, BTC, ETH], extra: { fetchMarks: async () => new Map([["ETH", 80]]) } });
    const alerts = new Alerts(h.store, h.accountId, () => undefined);
    const src: ApiSources = { manager: h.mgr, store: h.store, accountId: h.accountId, account: h.account, hub: h.hub, alerts, vault: "V", trader: "TR", bookCheckSeconds: 300, maxGrids: 5, now: () => 0 };
    h.chain.markets.ETH!.price = T(100);
    h.chain.move("ETH", 1000);
    await h.account.read(0);
    await flush();
    expect(botState(src).account).toMatchObject({ collateralUsd: 3000, equityUsd: expect.closeTo(2800, 6), outsideMarginUsd: expect.closeTo(32, 6), allocatedUsd: expect.closeTo(32, 6), freeUsd: expect.closeTo(2768, 6), outside: [{ symbol: "ETH", lots: 1000, priced: true }] });
    const blind = await setup({ markets: () => [SOL, BTC, ETH], extra: { fetchMarks: async () => new Map() } });
    const src2: ApiSources = { ...src, manager: blind.mgr, account: blind.account, hub: blind.hub, store: blind.store, accountId: blind.accountId };
    blind.chain.move("ETH", 1000);
    await blind.account.read(0);
    await flush();
    expect(botState(src2).account).toMatchObject({ collateralUsd: 3000, equityUsd: null, freeUsd: null, outsideMarginUsd: 0, outside: [{ symbol: "ETH", lots: 1000, priced: false }] });
    h.mgr.close();
    blind.mgr.close();
  });

  it("before the first account read: free collateral and equity are null, the margins are still the grids'", async () => {
    const { src, mgr, account } = await api();
    await mgr.start(cfg("SOL"));
    mgr.connected(); // a book check: the grid has a price
    await flush();
    const before = { ...src, account: { last: () => null, lastAt: () => null } };
    const s = botState(before);
    expect(s.account).toMatchObject({ collateralUsd: null, freeUsd: null, equityUsd: null, allocatedUsd: mgr.allocated() });
    expect(s.account.initialMarginUsd).toBeGreaterThan(0);
    expect(s.account.cancelMarginUsd).toBeCloseTo(0.75 * s.account.initialMarginUsd, 9);
    expect(account.last()).not.toBeNull();
    mgr.close();
  });

  it("the account guard's alerts are in the push while they hold", async () => {
    const { src, mgr, chain } = await api();
    await mgr.start(cfg("SOL"));
    chain.collateral = 400;
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(botState(src).alerts.map((a) => [a.id, a.gridId])).toEqual([["over-allocated", null]]);
    chain.collateral = 3000;
    chain.now += 2_000;
    mgr.connected();
    await flush();
    expect(botState(src).alerts).toEqual([]);
    mgr.close();
  });

  it("alerts carry their grid's id", async () => {
    const { src, mgr, alertsOf } = await api();
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    await alertsOf.raise("stop-triggered", "stop", 1, sol.id);
    expect(botState(src).alerts.map((a) => [a.kind, a.gridId])).toEqual([["stop-triggered", sol.id]]);
    mgr.close();
  });

  it("grids: the live ones from the manager, or every grid of the account from the store's summaries, newest first, paged", async () => {
    const { deps, mgr, store } = await api();
    // the list never loads full grids (their fills, orders and seqs)
    store.listGrids = async () => {
      throw new Error("the list read full grids");
    };
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    const btc = (await mgr.start(cfg("BTC"))) as { id: number };
    await mgr.stop(sol.id, {});
    await flush();
    // another account's grid is never listed
    const other = await store.ensureAccount({ vault: "w", trader: "t2", signer: "s" });
    const live = (await deps.grids({ live: true })) as { id: number; grid: { status: string }; stoppedAt: null; margin: unknown; view: unknown; pnl: unknown }[];
    expect(live.map((g) => [g.id, g.grid.status, g.stoppedAt])).toEqual([[btc.id, "running", null]]);
    expect(Object.keys(live[0]!).sort()).toEqual(["grid", "id", "margin", "pnl", "stoppedAt", "view"]);
    const all = (await deps.grids({})) as { id: number; grid: { status: string }; stoppedAt: number | null; view?: unknown }[];
    expect(all.map((g) => [g.id, g.grid.status])).toEqual([[btc.id, "running"], [sol.id, "stopped"]]);
    expect(all[1]!.stoppedAt).toEqual(expect.any(Number));
    expect(all[1]).not.toHaveProperty("view");
    expect(all[0]).toHaveProperty("view");
    // slim rows: no fills, orders, levels or seqs, the live one too
    for (const g of [...all, ...live]) expect(Object.keys(g.grid).sort()).toEqual([...SUMMARY_FIELDS].sort());
    expect(((await deps.grids({ before: btc.id })) as { id: number }[]).map((g) => g.id)).toEqual([sol.id]);
    expect(other).not.toBe(undefined);
    expect(PAGE).toBe(100);
    mgr.close();
  });

  it("grid: the live view when the manager has it, else the stored grid with its P&L; another account's is unknown", async () => {
    const { deps, mgr, store } = await api();
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    const btc = (await mgr.start(cfg("BTC"))) as { id: number };
    await mgr.stop(sol.id, {});
    await flush();
    const live = (await deps.grid(btc.id)) as Record<string, unknown>;
    expect(Object.keys(live).sort()).toEqual(["grid", "id", "log", "margin", "pnl", "stoppedAt", "view"]);
    expect(live.grid).not.toHaveProperty("appliedSeqs");
    expect(live.grid).toHaveProperty("levelTicks");
    const stopped = (await deps.grid(sol.id)) as Record<string, unknown>;
    expect(stopped.grid).not.toHaveProperty("appliedSeqs");
    expect(stopped.grid).toHaveProperty("fills");
    expect(Object.keys(stopped).sort()).toEqual(["grid", "id", "pnl", "stoppedAt"]);
    expect(stopped.pnl).toMatchObject({ floatingUsd: 0, positionLots: 0 });
    expect(await deps.grid(999)).toBe(null);
    const other = await store.ensureAccount({ vault: "w", trader: "t2", signer: "s" });
    const theirs = await store.createGrid(other, (await store.getGrid(sol.id))!.state, { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 });
    expect(await deps.grid(theirs)).toBe(null);
    expect(await deps.fills(theirs)).toBe(null);
    expect(await deps.events(theirs)).toBe(null);
    expect(await deps.pnl(theirs)).toBe(null);
    mgr.close();
  });

  it("fills, events and P&L snapshots of one grid; unknown ids are null", async () => {
    const { deps, mgr, chain, store } = await api();
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    mgr.routeFill("SOL", chain.fill("SOL", T(99), "s1:0"));
    await flush();
    const fills = (await deps.fills(sol.id)) as { rows: { priceTicks: number }[]; next: number | null };
    expect(fills.rows.map((f) => f.priceTicks)).toEqual([T(99)]);
    expect(fills.next).toBe(null);
    const events = (await deps.events(sol.id)) as { id: number; kind: string }[];
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((e) => e.id)).toEqual([...events.map((e) => e.id)].sort((a, b) => b - a));
    expect(((await deps.events(sol.id, events[0]!.id)) as unknown[]).length).toBe(events.length - 1);
    expect(await deps.pnl(sol.id)).toEqual([]);
    await store.addPnlSnapshot(sol.id, 5, T(100), { matchedUsd: 1, feesUsd: 0, fundingUsd: 0, floatingUsd: 0, totalUsd: 1, positionLots: 0 });
    expect(await deps.pnl(sol.id)).toEqual([{ at: 5, markTicks: T(100), pnl: expect.objectContaining({ totalUsd: 1 }) }]);
    expect(await deps.fills(999)).toBe(null);
    expect(await deps.events(999)).toBe(null);
    expect(await deps.pnl(999)).toBe(null);
    mgr.close();
  });

  it("start answers the new grid's id; stop passes the manager's answer through as a status", async () => {
    const { deps, mgr } = await api();
    const r = (await deps.start(cfg("SOL"))) as { ok: true; id: number };
    expect(r).toEqual({ ok: true, id: expect.any(Number) });
    expect(await deps.start(cfg("SOL"))).toEqual({ error: "a grid is already running on SOL; stop it first" });
    expect(await deps.stop(999, { close: false })).toEqual({ status: 404, body: { error: "no live grid 999" } });
    expect(await deps.stop(r.id, { close: false })).toEqual({ status: 200, body: { ok: true } });
    mgr.close();
  });

  it("the push carries each grid's newest 100 fills and none of its applied seqs", async () => {
    const { src, mgr } = await api();
    await mgr.start(cfg("SOL"));
    const v = mgr.live()[0]!;
    const fills: FillRecord[] = Array.from({ length: 500 }, (_, i) => ({ t: i, side: "buy", priceTicks: T(99), lots: 1, counter: null, seq: `s${i}:0` }));
    const big: GridView = { ...v, state: { ...v.state, fills, appliedSeqs: Array.from({ length: 1000 }, (_, i) => `${"x".repeat(80)}${i}:0`) } };
    const s = botState({ ...src, manager: { ...src.manager, live: () => [big], allocated: () => 0, accountTotals: () => mgr.accountTotals() } as ApiSources["manager"] });
    const g = s.grids[0]!.grid;
    expect(g).not.toHaveProperty("appliedSeqs");
    expect(g.fills.map((f) => f.t)).toEqual(Array.from({ length: 100 }, (_, i) => 400 + i));
    expect(JSON.stringify(s).length).toBeLessThan(40_000);
    mgr.close();
  });

  it("a grid whose resume failed raises its alert in the push", async () => {
    const { src, mgr } = await api();
    await mgr.start(cfg("SOL"));
    const v = mgr.live()[0]!;
    const s = botState({ ...src, manager: { ...src.manager, live: () => [{ ...v, pnl: null, margin: null, resumeFailed: true }], allocated: () => 0, accountTotals: () => mgr.accountTotals() } as ApiSources["manager"] });
    expect(s.alerts).toEqual([{ id: `resume-failed:${v.id}`, kind: "resume-failed", gridId: v.id, at: null, dismissible: false, message: `Grid #${v.id} on SOL could not be loaded at startup, so its orders are not being managed. Press Stop to try again, or Close position to cancel its orders and close the position.` }]);
    mgr.close();
  });

  it("a grid whose push entry can't be built shows its config, status and market only, flagged view-error, its error logged once; the other grids are untouched", async () => {
    const { src, mgr, store } = await api();
    const sol = (await mgr.start(cfg("SOL"))) as { id: number };
    await mgr.start(cfg("BTC"));
    const [v, w] = mgr.live();
    // a stored state with no fills: the push's slice of its fills throws
    const bad: GridView = { ...v!, state: { ...v!.state, fills: undefined as unknown as FillRecord[] } };
    const manager = { live: () => [bad, w!], allocated: () => mgr.allocated(), accountTotals: () => mgr.accountTotals(), pushFailed: (id: number, m: string) => mgr.pushFailed(id, m) } as unknown as ApiSources["manager"];
    const s = botState({ ...src, manager });
    expect(s.grids[0]).toEqual({ id: sol.id, grid: { config: v!.state.config, status: "running", market: v!.state.market, resting: {}, fills: [], levelTicks: [] }, pnl: null, margin: null, view: { midTicks: null, positionLots: null, collateralUsd: null, at: null }, log: [], note: "view-error" });
    expect(s.grids[1]!.grid.config.symbol).toBe("BTC");
    expect(s.grids[1]!.pnl).not.toBeNull();
    botState({ ...src, manager });
    await flush();
    const errors = (await store.events(sol.id, { limit: 100 })).filter((e) => e.kind === "error");
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/^could not show the grid on the page: /)]);
    // no status or config to show: left out
    const unreadable: GridView = { ...v!, state: { fills: undefined } as unknown as GridView["state"] };
    expect(botState({ ...src, manager: { ...manager, live: () => [unreadable, w!] } as ApiSources["manager"] }).grids.map((g) => g.grid.config.symbol)).toEqual(["BTC"]);
    mgr.close();
  });

  it("each grid of the push carries the manager's note only when it has one", async () => {
    const { src, mgr } = await api();
    await mgr.start(cfg("SOL"));
    const v = mgr.live()[0]!;
    expect(botState(src).grids[0]).not.toHaveProperty("note");
    for (const note of ["resuming", "resume-failed", "view-error"] as const) {
      const s = botState({ ...src, manager: { ...src.manager, live: () => [{ ...v, note }], allocated: () => 0, accountTotals: () => mgr.accountTotals() } as ApiSources["manager"] });
      expect(s.grids[0]!.note).toBe(note);
    }
    mgr.close();
  });
});
