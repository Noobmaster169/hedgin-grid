import { beforeEach, expect, it } from "vitest";
import { applyFill, buildGrid, type FillRecord, type GridConfig, type GridState, type MarketParams, withFill } from "../../src/grid.js";
import type { PerpMarket } from "../../src/phoenix/types.js";
import { LiveGridExists, SUMMARY_FIELDS, type Store, type SyncMarks, summaryOf } from "../../src/store/store.js";

/** $0.01 a tick, 100 lots a SOL: levels at $90, $91, … $110 are ticks 9000 … 11000, 50 lots an order. */
export const MARKET: MarketParams = { tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, maxLeverage: 10, maintenanceFraction: 0.05 };
const CFG: GridConfig = { symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, stopBelow: 80, marginBudgetUsd: 500 };
const SYNC: SyncMarks = { checkedSlot: 100, txSlot: 101, fillSlot: 102, lastLookAt: 1_700_000_000_123 };
const T0 = 1_700_000_000_000;

export const perpMarket = (symbol: string): PerpMarket => ({
  symbol, assetId: 1, marketPubkey: `${symbol}-book`, splinePubkey: null, active: true, isolatedOnly: false, openInterestCapBase: 1e9,
  assetClass: "crypto", name: symbol, logoUri: null,
  tickSize: MARKET.tickSize, baseLotsDecimals: MARKET.baseLotsDecimals, makerFee: MARKET.makerFee!, takerFee: MARKET.takerFee!, maxLeverage: MARKET.maxLeverage!, maintenanceFraction: MARKET.maintenanceFraction!, tierMaxLots: 1_000_000,
});

const grid = (cfg: GridConfig = CFG): GridState => {
  const g = buildGrid(cfg, MARKET, 100, T0);
  if ("error" in g) throw new Error(g.error);
  return g;
};

/** A stream fill on the grid, with the record the engine keeps of it. */
function fill(s: GridState, seq: string, side: "buy" | "sell", priceTicks: number, lots: number, t: number): GridState {
  const r = applyFill(s, { seq, side, priceTicks, lots });
  const placed = r.actions.find((a) => a.kind === "place");
  const record: FillRecord = { t, side, priceTicks, lots, counter: placed?.kind === "place" ? { side: placed.side, priceTicks: placed.priceTicks } : null, sig: seq.split(":")[0], seq };
  return { ...r.state, fills: [...r.state.fills, record] };
}

let vaults = 0;

export function storeContract(make: () => Promise<Store>): void {
  let store: Store;
  let account: number;

  beforeEach(async () => {
    store = await make();
    account = await store.ensureAccount({ vault: `vault-${process.pid}-${Date.now()}-${vaults++}`, trader: "trader", signer: "signer" });
    await store.upsertMarkets([perpMarket("SOL"), perpMarket("BTC")], T0);
  });

  it("a grid saved and loaded is the same grid", async () => {
    const s = { ...grid(), status: "starting" as const };
    const id = await store.createGrid(account, s, SYNC);
    const running = { ...s, status: "running" as const, traderId: 7 };
    await store.saveGrid(id, running, SYNC);
    const loaded = await store.loadGrids(account, ["running"]);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual({ id, accountId: account, state: running, sync: SYNC, stoppedAt: null });
    expect(loaded[0]!.state.market).toStrictEqual(MARKET);
    expect(await store.loadGrids(account, ["stopped", "halted"])).toEqual([]);
    expect(await store.getGrid(id)).toEqual(loaded[0]);
    expect(await store.getGrid(id + 1000)).toBeNull();
  });

  it("a halted grid keeps the position its halting check read across a reload (a restart); none stored stays absent", async () => {
    const id = await store.createGrid(account, { ...grid(), status: "running" as const, traderId: 7 }, SYNC);
    await store.saveGrid(id, { ...grid(), status: "halted", traderId: 7, haltKind: "book", haltReason: "none of our orders are on the book", haltPositionLots: -49 }, SYNC);
    const [row] = await store.loadGrids(account, ["halted"]);
    expect(row!.state.haltPositionLots).toBe(-49);
    expect((await store.getGrid(id))!.state.haltPositionLots).toBe(-49);
    const other = await store.createGrid(account, { ...grid({ ...CFG, symbol: "BTC" }), status: "running" as const, traderId: 8 }, SYNC);
    expect((await store.getGrid(other))!.state.haltPositionLots ?? null).toBeNull();
  });

  it("keeps a grid's mode; a grid with none loads with none", async () => {
    const id = await store.createGrid(account, { ...grid({ ...CFG, mode: "long" }), status: "running" as const, traderId: 7 }, SYNC);
    expect((await store.getGrid(id))!.state.config.mode).toBe("long");
    const other = await store.createGrid(account, { ...grid({ ...CFG, symbol: "BTC" }), status: "running" as const, traderId: 8 }, SYNC);
    expect("mode" in (await store.getGrid(other))!.state.config).toBe(false);
  });

  it("keeps an opening fill (taker fee), an open transaction and an open-failed stop", async () => {
    let s: GridState = { ...grid({ ...CFG, mode: "long" }), status: "starting" as const };
    const id = await store.createGrid(account, s, SYNC);
    await store.orderTxSent({ gridId: id, kind: "open", signature: "txOpen", levels: [], fast: false, computeUnits: null, microLamports: null, sentAt: T0 });
    s = withFill(s, "buy", 10010, 500, { rate: MARKET.takerFee });
    s = { ...s, status: "running", traderId: 7, fills: [{ t: T0 + 1, side: "buy", priceTicks: 10010, lots: 500, counter: null, via: "open", sig: "txOpen", seq: "open:txOpen" }] };
    await store.saveGrid(id, s, SYNC);
    const totals = await store.fillTotals(id);
    expect(totals.quoteUsd).toBeCloseTo(s.cashUsd, 6);
    expect(totals.feeUsd).toBeCloseTo(s.feesUsd, 6);
    expect((await store.getGrid(id))!.state.fills.at(-1)!.via).toBe("open");
    const other = await store.createGrid(account, { ...grid({ ...CFG, symbol: "BTC", mode: "short" }), status: "starting" as const }, SYNC);
    await store.saveGrid(other, { ...grid({ ...CFG, symbol: "BTC", mode: "short" }), status: "stopped", stoppedBy: "open-failed", closed: true, haltReason: "did not fill" }, SYNC);
    const st = (await store.getGrid(other))!.state;
    expect([st.status, st.stoppedBy, st.closed]).toEqual(["stopped", "open-failed", true]);
  });

  it("saveGrid stores a fill once however many times the state carrying it is saved", async () => {
    const id = await store.createGrid(account, grid(), SYNC);
    const s = fill(grid(), "sigA:0", "buy", 9900, 50, T0 + 1);
    await store.saveGrid(id, s, SYNC);
    await store.saveGrid(id, s, SYNC);
    expect(await store.fills(id, { limit: 10 })).toEqual(s.fills);
    const loaded = (await store.getGrid(id))!.state;
    expect(loaded.fills).toEqual(s.fills);
    expect(loaded.appliedSeqs).toEqual(["sigA:0"]);
    // a store that saw a state without seqs keys its records by place, so the same list saved again adds nothing
    const bare = { ...s, fills: [{ ...s.fills[0]!, seq: undefined, sig: undefined, via: "book" as const, since: T0 }] };
    await store.saveGrid(id, bare, SYNC);
    await store.saveGrid(id, bare, SYNC);
    expect(await store.fills(id, { limit: 10 })).toEqual([{ ...bare.fills[0], seq: `book:${T0 + 1}:0` }, s.fills[0]]);
  });

  it("saveGrid rewrites only the resting orders that changed", async () => {
    const s0 = grid();
    const id = await store.createGrid(account, s0, SYNC);
    const s = fill(s0, "sigA:0", "buy", 9900, 50, T0 + 1);
    await store.saveGrid(id, s, SYNC);
    const resting = (await store.getGrid(id))!.state.resting;
    expect(resting[9]).toBeUndefined();
    expect(resting[10]).toEqual({ side: "sell", priceTicks: 10000, remainingLots: 50, counter: true });
    expect(resting).toEqual(s.resting);
    // a partial fill changes one order's remaining lots
    const p = fill(s, "sigB:0", "buy", 9800, 20, T0 + 2);
    await store.saveGrid(id, p, SYNC);
    expect((await store.getGrid(id))!.state.resting).toEqual(p.resting);
    expect(p.resting[8]!.remainingLots).toBe(30);
  });

  it("a stopped grid keeps its fills and loses its resting orders", async () => {
    const id = await store.createGrid(account, grid(), SYNC);
    const s = fill(grid(), "sigA:0", "buy", 9900, 50, T0 + 1);
    await store.saveGrid(id, s, SYNC);
    const before = Date.now();
    await store.saveGrid(id, { ...s, status: "stopped", stoppedBy: "user" }, SYNC);
    const stopped = (await store.getGrid(id))!;
    expect(stopped.state.resting).toEqual({});
    expect(stopped.state.fills).toEqual(s.fills);
    expect(stopped.state.status).toBe("stopped");
    expect(stopped.state.stoppedBy).toBe("user");
    expect(stopped.stoppedAt).toBeGreaterThanOrEqual(before - 1000);
    // the first stop's time stays
    await store.saveGrid(id, { ...s, status: "stopped", stoppedBy: "user", closed: true }, SYNC);
    expect((await store.getGrid(id))!.stoppedAt).toBe(stopped.stoppedAt);
    const halted = await store.createGrid(account, grid(), SYNC);
    await store.saveGrid(halted, { ...grid(), status: "halted", haltKind: "position", haltReason: "moved" }, SYNC);
    expect((await store.getGrid(halted))!.state).toMatchObject({ resting: {}, status: "halted", haltKind: "position", haltReason: "moved" });
    expect((await store.getGrid(halted))!.stoppedAt).toBeNull();
  });

  it("createGrid refuses a second live grid on the market with LiveGridExists, and accepts one after the first stops", async () => {
    const first = await store.createGrid(account, { ...grid(), status: "starting" }, SYNC);
    await expect(store.createGrid(account, grid(), SYNC)).rejects.toBeInstanceOf(LiveGridExists);
    const btc = await store.createGrid(account, grid({ ...CFG, symbol: "BTC" }), SYNC);
    await store.saveGrid(first, { ...grid(), status: "stopped", stoppedBy: "user" }, SYNC);
    const second = await store.createGrid(account, grid(), SYNC);
    // a stopped grid cannot come back while another runs on its market
    await expect(store.saveGrid(first, grid(), SYNC)).rejects.toBeInstanceOf(LiveGridExists);
    expect((await store.getGrid(first))!.state.status).toBe("stopped");
    expect((await store.listGrids(account, { limit: 10 })).map((g) => g.id)).toEqual([second, btc, first]);
    expect((await store.listGrids(account, { live: true, limit: 10 })).map((g) => g.id)).toEqual([second, btc]);
    expect((await store.listGrids(account, { live: false, limit: 10 })).map((g) => g.id)).toEqual([first]);
    expect((await store.listGrids(account, { limit: 1, before: second })).map((g) => g.id)).toEqual([btc]);
    // the summaries: the same rows, order and paging, each the summary of its full grid
    expect((await store.listGridSummaries(account, { limit: 10 })).map((g) => g.id)).toEqual([second, btc, first]);
    expect((await store.listGridSummaries(account, { live: true, limit: 10 })).map((g) => g.id)).toEqual([second, btc]);
    expect((await store.listGridSummaries(account, { live: false, limit: 10 })).map((g) => g.id)).toEqual([first]);
    expect((await store.listGridSummaries(account, { limit: 1, before: second })).map((g) => g.id)).toEqual([btc]);
    for (const s of await store.listGridSummaries(account, { limit: 10 })) {
      const full = (await store.getGrid(s.id))!;
      expect(s).toEqual({ id: full.id, accountId: account, stoppedAt: full.stoppedAt, state: summaryOf(full.state) });
      expect(Object.keys(s.state).sort()).toEqual([...SUMMARY_FIELDS].sort());
    }
  });

  it("the sum of a grid's fill quotes is its cash, and of its fill fees its fees", async () => {
    let s = grid();
    const id = await store.createGrid(account, s, SYNC);
    s = fill(s, "sigA:0", "buy", 9900, 20, T0 + 1); // partial
    s = fill(s, "sigA:1", "buy", 9900, 30, T0 + 2); // the rest: counter sell at level 10
    await store.saveGrid(id, s, SYNC);
    s = fill(s, "sigB:0", "sell", 10000, 50, T0 + 3); // the round trip
    // a close at market pays the taker fee
    s = withFill(s, "buy", 9950, 50, { rate: MARKET.takerFee });
    s = { ...s, fills: [...s.fills, { t: T0 + 4, side: "buy", priceTicks: 9950, lots: 50, counter: null, via: "close", sig: "sigC", seq: "close:sigC" }] };
    await store.saveGrid(id, s, SYNC);
    const totals = await store.fillTotals(id);
    expect(s.cashUsd).not.toBe(0);
    expect(totals.quoteUsd).toBeCloseTo(s.cashUsd, 6);
    expect(totals.feeUsd).toBeCloseTo(s.feesUsd, 6);
    const loaded = (await store.getGrid(id))!.state;
    expect(loaded.cashUsd).toBeCloseTo(s.cashUsd, 6);
    expect(loaded.feesUsd).toBeCloseTo(s.feesUsd, 6);
    expect(loaded.roundTrips).toBe(1);
    expect(loaded.appliedSeqs).toEqual(["sigA:0", "sigA:1", "sigB:0"]);
  });

  it("fills() pages newest first with before", async () => {
    let s = grid();
    const id = await store.createGrid(account, s, SYNC);
    for (let i = 0; i < 5; i++) s = { ...s, fills: [...s.fills, { t: T0 + i, side: "buy", priceTicks: 9000 + i, lots: 1, counter: null, seq: `s${i}:0` }] };
    await store.saveGrid(id, s, SYNC);
    const first = await store.fillsPage(id, { limit: 2 });
    expect(first.rows.map((f) => f.seq)).toEqual(["s4:0", "s3:0"]);
    expect(first.next).not.toBeNull();
    expect((await store.fills(id, { limit: 2, before: first.next! })).map((f) => f.seq)).toEqual(["s2:0", "s1:0"]);
    const second = await store.fillsPage(id, { limit: 2, before: first.next! });
    const last = await store.fillsPage(id, { limit: 2, before: second.next! });
    expect(last).toEqual({ rows: [s.fills[0]], next: null });
    expect((await store.fillsPage(id, { limit: 5 })).next).toBeNull();
  });

  it("events and P&L snapshots list newest first", async () => {
    const id = await store.createGrid(account, grid(), SYNC);
    for (let i = 0; i < 3; i++) await store.addEvent(id, "fill", `fill ${i}`, T0 + i);
    const events = await store.events(id, { limit: 2 });
    expect(events.map((e) => ({ gridId: e.gridId, kind: e.kind, message: e.message, at: e.at }))).toEqual([
      { gridId: id, kind: "fill", message: "fill 2", at: T0 + 2 },
      { gridId: id, kind: "fill", message: "fill 1", at: T0 + 1 },
    ]);
    expect((await store.events(id, { limit: 5, before: events[1]!.id })).map((e) => e.message)).toEqual(["fill 0"]);
    const pnl = { matchedUsd: 1.5, feesUsd: 0.25, fundingUsd: -0.125, floatingUsd: 2.5, totalUsd: 3.625, positionLots: 50 };
    await store.addPnlSnapshot(id, T0, 10000, pnl);
    await store.addPnlSnapshot(id, T0 + 300_000, 10050.5, { ...pnl, totalUsd: 4 });
    await store.addPnlSnapshot(id, T0 + 300_000, 1, pnl);
    expect(await store.pnlSnapshots(id, { limit: 5 })).toEqual([
      { at: T0 + 300_000, markTicks: 10050.5, pnl: { ...pnl, totalUsd: 4 } },
      { at: T0, markTicks: 10000, pnl },
    ]);
    expect(await store.pnlSnapshots(id, { limit: 1 })).toHaveLength(1);
  });

  it("order transactions go sent → settled, and openOrderTxs lists only sent and unknown", async () => {
    const id = await store.createGrid(account, grid(), SYNC);
    const sent = { gridId: id, kind: "place" as const, levels: [9, 10], fast: true, computeUnits: 200_000, microLamports: 5_000, sentAt: T0 };
    const a = await store.orderTxSent({ ...sent, signature: "txA" });
    const b = await store.orderTxSent({ ...sent, signature: "txB", kind: "cancel", levels: [], fast: false, computeUnits: null, microLamports: null, sentAt: T0 + 1 });
    const c = await store.orderTxSent({ ...sent, signature: "txC", sentAt: T0 + 2 });
    await store.orderTxSettled("txA", { status: "confirmed", slot: 555, at: T0 + 10 });
    await store.orderTxSettled("txC", { status: "unknown", error: "status unreadable", at: T0 + 11 });
    expect(await store.openOrderTxs(account)).toEqual([
      { ...sent, id: b, signature: "txB", kind: "cancel", levels: [], fast: false, computeUnits: null, microLamports: null, sentAt: T0 + 1, status: "sent", slot: null, error: null, settledAt: null },
      { ...sent, id: c, signature: "txC", sentAt: T0 + 2, status: "unknown", slot: null, error: "status unreadable", settledAt: T0 + 11 },
    ]);
    await store.orderTxSettled("txB", { status: "failed", error: "boom", at: T0 + 12 });
    await store.orderTxSettled("txC", { status: "confirmed", slot: 556, at: T0 + 13 });
    expect(await store.openOrderTxs(account)).toEqual([]);
    expect(a).not.toBe(b);
  });

  it("alerts: added, listed while open, gone once dismissed; dismissing twice is false", async () => {
    const id = await store.createGrid(account, grid(), SYNC);
    const a = await store.addAlert({ accountId: account, gridId: id, kind: "close-failed", message: "the close failed", at: T0 });
    const b = await store.addAlert({ accountId: account, gridId: null, kind: "stream-missed", message: "fills missed", at: T0 + 1 });
    expect(await store.openAlerts(account)).toEqual([
      { id: a, accountId: account, gridId: id, kind: "close-failed", message: "the close failed", at: T0 },
      { id: b, accountId: account, gridId: null, kind: "stream-missed", message: "fills missed", at: T0 + 1 },
    ]);
    expect(await store.dismissAlert(a, T0 + 2)).toBe(true);
    expect(await store.dismissAlert(a, T0 + 3)).toBe(false);
    expect(await store.dismissAlert(b + 1000, T0 + 3)).toBe(false);
    expect((await store.openAlerts(account)).map((x) => x.id)).toEqual([b]);
  });

  it("funding rows are idempotent by (symbol, hour) and sum over a window", async () => {
    const H = 3_600_000;
    expect(await store.latestFundingAt(account)).toBeNull();
    const rows = [
      { symbol: "SOL", at: T0, paymentUsd: -0.5, ratePct: 0.001, positionSize: 1.5 },
      { symbol: "SOL", at: T0 + H, paymentUsd: 0.25, ratePct: -0.0005, positionSize: 1.5 },
      { symbol: "SOL", at: T0 + 2 * H, paymentUsd: -0.125, ratePct: 0.0002, positionSize: 1.5 },
      { symbol: "BTC", at: T0 + H, paymentUsd: 9, ratePct: 0.001, positionSize: 0.1 },
    ];
    await store.addFunding(account, rows);
    await store.addFunding(account, [{ ...rows[1]!, paymentUsd: 100 }]);
    expect(await store.fundingSum(account, "SOL", T0, null)).toBeCloseTo(-0.375, 8);
    expect(await store.fundingSum(account, "SOL", T0, T0 + 2 * H)).toBeCloseTo(-0.25, 8);
    expect(await store.fundingSum(account, "SOL", T0 + 1, T0 + 2 * H + 1)).toBeCloseTo(0.125, 8);
    expect(await store.fundingSum(account, "BTC", T0, null)).toBeCloseTo(9, 8);
    expect(await store.fundingSum(account, "SOL", T0 + 3 * H, null)).toBe(0);
    expect(await store.latestFundingAt(account)).toBe(T0 + 2 * H);
  });

  it("usage rows add up when the same minute is written twice", async () => {
    // usage is not per account: a minute far from other tests' keeps this one's rows its own
    const M = T0 + 60_000 * (1000 + Math.floor(Math.random() * 1e6));
    const row = { minute: M, symbol: "SOL", dimension: "kind" as const, key: "getAccountInfo", calls: 3, bytes: 1000, billableCalls: 2 };
    const shared = { minute: M + 60_000, symbol: "", dimension: "purpose" as const, key: "book-check", calls: 1, bytes: 10, billableCalls: 1 };
    await store.addUsage([row, shared]);
    await store.addUsage([row]);
    const since = (await store.usageSince(M)).filter((r) => r.minute <= M + 60_000);
    expect(since).toEqual([{ ...row, calls: 6, bytes: 2000, billableCalls: 4 }, shared]);
    expect((await store.usageSince(M + 1)).filter((r) => r.minute <= M + 60_000)).toEqual([shared]);
  });
}
