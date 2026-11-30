import { afterAll, describe, expect, it } from "vitest";
import type { GridState } from "../../src/grid.js";
import { accountMargin, budgetProblem, gridMargin, guard, largestBudgetUsd } from "../../src/margin.js";
import { Meter } from "../../src/meter.js";
import type { PerpMarket } from "../../src/phoenix/types.js";
import { ImportRefused, budgetReport, importJson, prepareGrid } from "../../src/store/import.js";
import { MemoryStore } from "../../src/store/memoryStore.js";
import { type Db, migrate, openDb } from "../../src/store/pg.js";
import { PgStore } from "../../src/store/pgStore.js";
import type { Store } from "../../src/store/store.js";
import { SOL, flush, setup } from "../fakeChain.js";

const URL = process.env.TEST_DATABASE_URL;
const NOW = 1_700_000_900_000;
/** The mark at import, in ticks ($100.00 at $0.01 a tick). */
const MARK = 10_000;

/** The current market as Phoenix's API lists it: $0.01 a tick, 100 lots a SOL, 25x, maintenance 2 %. */
const CURRENT: PerpMarket = { ...SOL, makerFee: 0.0002, takerFee: 0.0006 };

/**
 * `data/grid.json` as the previous version saved it: the bare grid object, before P&L fields, fill `seq`s or
 * a margin budget existed, its `market` the whole Phoenix market object of the day (no margin rules then).
 * Range $98–$102, 4 levels, 49 lots an order, started at level 2 ($100). A buy at $99 filled (counter sell
 * at $100), then that sell filled (counter buy at $99): one round trip, back at level 2, no position.
 */
const oldFile = (over: Record<string, unknown> = {}): GridState =>
  ({
    config: { symbol: "SOL", lower: 98, upper: 102, levels: 4, usdPerOrder: 50 },
    market: { symbol: "SOL", assetId: 1, marketPubkey: "bookSOL", tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, active: true },
    levelTicks: [9800, 9900, 10000, 10100, 10200],
    sizeLots: 49,
    e0: 2,
    e: 2,
    resting: {
      0: { side: "buy", priceTicks: 9800, remainingLots: 49, counter: false },
      1: { side: "buy", priceTicks: 9900, remainingLots: 49, counter: true },
      3: { side: "sell", priceTicks: 10100, remainingLots: 49, counter: false },
      4: { side: "sell", priceTicks: 10200, remainingLots: 49, counter: false },
    },
    appliedSeqs: ["sigA:0", "sigB:3"],
    roundTrips: 1,
    spreadUsd: 0.49,
    status: "running",
    haltReason: null,
    traderId: 7,
    startedAt: 1_700_000_000_000,
    basePositionLots: 0,
    haltKind: null,
    fills: [
      { t: 1_700_000_100_000, side: "buy", priceTicks: 9900, lots: 49, counter: { side: "sell", priceTicks: 10000 }, sig: "sigA" },
      { t: 1_700_000_200_000, side: "sell", priceTicks: 10000, lots: 49, counter: { side: "buy", priceTicks: 9900 }, sig: "sigB" },
    ],
    ...over,
  }) as unknown as GridState;

/** One finished minute as the previous version appended it to `data/rpc-usage.jsonl`. */
const usageLine = (minute: number, byKind: Record<string, { calls: number; bytes: number }>, byPurpose: Record<string, { calls: number; bytes: number; billable: number }>) =>
  JSON.stringify({ minute, byKind, byPurpose });
const M0 = 1_700_000_040_000;
const USAGE = [
  usageLine(M0, { getAccountInfo: { calls: 3, bytes: 3_000_000 }, "grpc:transaction": { calls: 40, bytes: 200_000 } }, { "book-check": { calls: 3, bytes: 3_000_000, billable: 3 }, stream: { calls: 40, bytes: 200_000, billable: 0 } }),
  usageLine(M0 + 60_000, { sendTransaction: { calls: 2, bytes: 4_000 } }, { "place-order": { calls: 2, bytes: 4_000, billable: 2 } }),
];

const open: Db[] = [];
afterAll(async () => {
  for (const db of open) await db.close();
});

/** Each test gets an empty store: usage rows are not per account, and a second import must find none. */
const stores: [string, (() => Promise<Store>) | null][] = [
  ["memory", async () => new MemoryStore()],
  [
    "postgres",
    URL
      ? async () => {
          const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
          const admin = openDb(URL);
          open.push(admin);
          await admin.pool.query(`create schema ${schema}`);
          const db = openDb(`${URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`);
          open.push(db);
          await migrate(db);
          return new PgStore(db);
        }
      : null,
  ],
];

for (const [name, make] of stores) {
  describe.skipIf(!make)(`importJson (${name})`, () => {
    const fresh = async () => {
      const store = await make!();
      const accountId = await store.ensureAccount({ vault: "vault", trader: "trader", signer: "signer" });
      return { store, accountId };
    };
    const run = (store: Store, accountId: number, grid: GridState | null, usageLines: string[] = [], market: PerpMarket = CURRENT, budgetUsd: number | null = 50) =>
      importJson(store, { accountId, grid, usageLines, market, markTicks: MARK, now: NOW, ...(budgetUsd !== null ? { budgetUsd } : {}) });

    it("the live grid's file imports to one running grid with its resting orders and fills", async () => {
      const { store, accountId } = await fresh();
      const r = await run(store, accountId, oldFile());
      expect(r).toMatchObject({ gridId: expect.any(Number), fills: 2, usageRows: 0 });
      const rows = await store.listGrids(accountId, { limit: 10 });
      expect(rows.map((g) => [g.id, g.state.status])).toEqual([[r.gridId, "running"]]);
      const g = rows[0]!;
      expect(g.state.resting).toEqual(oldFile().resting);
      expect([g.state.e, g.state.e0, g.state.traderId, g.state.roundTrips, g.state.spreadUsd]).toEqual([2, 2, 7, 1, 0.49]);
      expect(g.state.fills.map((f) => [f.side, f.priceTicks, f.lots, f.sig])).toEqual([["buy", 9900, 49, "sigA"], ["sell", 10000, 49, "sigB"]]);
      // the frozen market: the file's own fees, the margin rules the file lacks from the current market
      expect(g.state.market).toEqual({ tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, maxLeverage: 25, maintenanceFraction: 0.02 });
      // the first book check establishes the marks
      expect(g.sync).toEqual({ checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: NOW });
    });

    it("a file saved before P&L tracking imports through withPnlFields", async () => {
      const { store, accountId } = await fresh();
      const r = await run(store, accountId, oldFile());
      const g = (await store.getGrid(r.gridId!))!.state;
      // back at its start level: its quote is its matched spread; fees are the maker fee on its two fills
      expect(g.cashUsd).toBeCloseTo(0.49, 9);
      expect(g.feesUsd).toBeCloseTo((48.51 + 49) * 0.0001, 9);
      expect([g.fundingUsd, g.stoppedBy, g.closed]).toEqual([0, null, false]);
    });

    it("importing twice is refused", async () => {
      const { store, accountId } = await fresh();
      await run(store, accountId, oldFile(), USAGE);
      await expect(run(store, accountId, oldFile(), USAGE)).rejects.toThrow(ImportRefused);
      await expect(run(store, accountId, oldFile(), USAGE)).rejects.toThrow(/already has 1 grid/);
      expect(await store.listGrids(accountId, { limit: 10 })).toHaveLength(1);
      // the usage was not added a second time
      expect((await store.usageSince(0)).find((u) => u.dimension === "kind" && u.key === "getAccountInfo")?.calls).toBe(3);
    });

    it("usage with no grid file is not imported a second time", async () => {
      const { store, accountId } = await fresh();
      await run(store, accountId, null, USAGE);
      await expect(run(store, accountId, null, USAGE)).rejects.toThrow(/RPC usage/);
    });

    it("usage lines become rows that report the same totals", async () => {
      const { store, accountId } = await fresh();
      const r = await run(store, accountId, null, USAGE);
      expect(r).toMatchObject({ gridId: null, fills: 0, usageRows: 6, usageMinutes: 2, skippedLines: 0, usageError: null });
      expect(await store.usageSince(0)).toContainEqual({ minute: M0, symbol: "", dimension: "kind", key: "grpc:transaction", calls: 40, bytes: 200_000, billableCalls: 0 });
      const meter = new Meter({ sink: { add: (rows) => store.addUsage(rows), since: (ms) => store.usageSince(ms) }, pricing: { perMillionCalls: 10, perGb: 0.08 }, now: () => M0 + 120_000 });
      await meter.load();
      const rep = meter.report("1h");
      // the previous version's report of the same file: calls and bytes by kind, billable = calls of non-gRPC kinds
      expect(rep.totals.calls).toBe(45);
      expect(rep.totals.bytes).toBe(3_204_000);
      expect(rep.totals.costUsd).toBeCloseTo((5 / 1e6) * 10 + (3_204_000 / 1e9) * 0.08, 12);
      expect(rep.byPurpose.map((p) => [p.key, p.calls, p.bytes])).toEqual([["book-check", 3, 3_000_000], ["stream", 40, 200_000], ["place-order", 2, 4_000]]);
    });

    it("a running grid with no trader id is refused", async () => {
      const { store, accountId } = await fresh();
      await expect(run(store, accountId, oldFile({ traderId: null }), USAGE)).rejects.toThrow(/caught while it was starting/);
      expect(await store.listGrids(accountId, { limit: 10 })).toEqual([]);
      expect(await store.usageSince(0)).toEqual([]);
    });

    it("no grid imports nothing and is not an error", async () => {
      const { store, accountId } = await fresh();
      expect(await run(store, accountId, null)).toMatchObject({ gridId: null, fills: 0, usageRows: 0, budget: null });
      expect(await store.listGrids(accountId, { limit: 10 })).toEqual([]);
    });

    it("a stopped grid becomes a history row; a halted one is imported halted", async () => {
      const a = await fresh();
      const stopped = await run(a.store, a.accountId, oldFile({ status: "stopped", stoppedBy: "user" }));
      expect((await a.store.getGrid(stopped.gridId!))!.state.status).toBe("stopped");
      expect((await a.store.listGrids(a.accountId, { live: true, limit: 10 }))).toEqual([]);
      const b = await fresh();
      const halted = await run(b.store, b.accountId, oldFile({ status: "halted", haltKind: "position", haltReason: "position changed" }));
      expect((await b.store.getGrid(halted.gridId!))!.state).toMatchObject({ status: "halted", haltKind: "position", resting: {} });
    });

    it("a live grid needs a budget: without one nothing is written", async () => {
      const { store, accountId } = await fresh();
      await expect(run(store, accountId, oldFile(), USAGE, CURRENT, null)).rejects.toThrow(/the SOL grid in grid\.json is running: give it a margin budget with --budget/);
      await expect(run(store, accountId, oldFile({ status: "halted", haltKind: "book", haltReason: "x" }), [], CURRENT, null)).rejects.toThrow(ImportRefused);
      expect(await store.listGrids(accountId, { limit: 10 })).toEqual([]);
      expect(await store.usageSince(0)).toEqual([]);
      // a stopped grid needs none
      expect((await run(store, accountId, oldFile({ status: "stopped", stoppedBy: "user" }), [], CURRENT, null)).budget).toBeNull();
    });

    it("a budget below the margin the grid needs is refused, by Start's own rule, and nothing is written", async () => {
      const { store, accountId } = await fresh();
      // the short side: 0.98 SOL at the sells' average $101.50 / 25 = $3.98
      await expect(run(store, accountId, oldFile(), USAGE, CURRENT, 3.5)).rejects.toThrow("--budget $3.50 is refused: this grid needs $3.98 of initial margin at 25x, more than its budget of $3.50");
      expect(await store.listGrids(accountId, { limit: 10 })).toEqual([]);
      expect(await store.usageSince(0)).toEqual([]);
    });

    it("a budget whose estimated liquidation price falls inside the range is refused, by Start's own rule", async () => {
      const { store, accountId } = await fresh();
      // at 1000x the margin needed is $0.10, but $1 (with the round trip's $0.49 and $0.01 of fees) carries the two
      // buys only to (96.53 - 1.48) / (0.98 x 0.98) = $98.97
      await expect(run(store, accountId, oldFile(), [], { ...CURRENT, maxLeverage: 1000 }, 1)).rejects.toThrow("--budget $1.00 is refused: with its budget of $1.00, this grid could be liquidated near $98.97, inside its own range (98–102), if the price falls through every buy.");
      expect(await store.listGrids(accountId, { limit: 10 })).toEqual([]);
    });

    it("a budget that passes is the grid's: imported with its margin at the mark", async () => {
      const { store, accountId } = await fresh();
      const r = await run(store, accountId, oldFile(), [], CURRENT, 40);
      const g = (await store.getGrid(r.gridId!))!.state;
      expect(g.config.marginBudgetUsd).toBe(40);
      expect(r.budget).toEqual({ budgetUsd: 40, markTicks: MARK, margin: gridMargin(g, MARK, 40) });
      expect(budgetProblem(g, gridMargin(g, MARK, 40), 40)).toBeNull();
      // whatever budget the file had, the one given is the grid's
      const b = await fresh();
      const f = oldFile();
      const s = await run(b.store, b.accountId, { ...f, config: { ...f.config, marginBudgetUsd: 300 } }, [], CURRENT, 40);
      expect((await b.store.getGrid(s.gridId!))!.state.config.marginBudgetUsd).toBe(40);
    });

    it("a market without margin rules is refused", async () => {
      const { store, accountId } = await fresh();
      const bare = { ...CURRENT, maxLeverage: undefined, maintenanceFraction: undefined } as unknown as PerpMarket;
      await expect(run(store, accountId, oldFile(), [], bare)).rejects.toThrow(/margin rules/);
      expect(await store.listGrids(accountId, { limit: 10 })).toEqual([]);
    });

    it("a market whose ticks or lots differ from the grid's is refused", async () => {
      const { store, accountId } = await fresh();
      await expect(run(store, accountId, oldFile(), [], { ...CURRENT, tickSize: 10 })).rejects.toThrow(/tick size/);
      await expect(run(store, accountId, oldFile(), [], { ...CURRENT, symbol: "BTC" })).rejects.toThrow(/SOL/);
    });

    it("every imported fill has a unique seq, and saving the loaded grid again adds no fill rows", async () => {
      const { store, accountId } = await fresh();
      const f = oldFile();
      // the same fill time twice: the index keeps their seqs apart
      const fills = [...f.fills, { ...f.fills[1]!, t: f.fills[0]!.t, sig: undefined, via: "book" as const }];
      const r = await run(store, accountId, { ...f, fills });
      expect(r.fills).toBe(3);
      const loaded = (await store.getGrid(r.gridId!))!;
      const seqs = loaded.state.fills.map((x) => x.seq);
      // stream records take their seq from the file's appliedSeqs; the book record the store's fallback
      expect(seqs).toEqual(["sigA:0", "sigB:3", "book:1700000100000:2"]);
      await store.saveGrid(r.gridId!, loaded.state, loaded.sync);
      expect((await store.fillsPage(r.gridId!, { limit: 100 })).rows).toHaveLength(3);
    });

    it("a stream record whose sig matches no single applied seq gets the fallback", async () => {
      const { store, accountId } = await fresh();
      const r = await run(store, accountId, oldFile({ appliedSeqs: ["sigA:0", "sigA:1"] }));
      expect((await store.getGrid(r.gridId!))!.state.fills.map((x) => x.seq)).toEqual(["stream:1700000100000:0", "stream:1700000200000:1"]);
    });

    it("malformed usage lines are skipped and counted", async () => {
      const { store, accountId } = await fresh();
      const lines = [USAGE[0]!, "{not json", "", JSON.stringify({ minute: "x", byKind: {} }), JSON.stringify({ minute: M0, byKind: { a: { calls: "1", bytes: 2 } }, byPurpose: {} }), "null", USAGE[1]!];
      const r = await run(store, accountId, null, lines);
      expect(r).toMatchObject({ usageMinutes: 2, usageRows: 6, skippedLines: 4 });
    });

    it("more than 500 usage rows are written in several calls of at most 500", async () => {
      const { store, accountId } = await fresh();
      const calls: number[] = [];
      const add = store.addUsage.bind(store);
      store.addUsage = async (rows) => (calls.push(rows.length), add(rows));
      // 300 minutes × 2 rows (one kind, one purpose)
      const lines = Array.from({ length: 300 }, (_, i) => usageLine(M0 + i * 60_000, { getSlot: { calls: 1, bytes: 10 } }, { other: { calls: 1, bytes: 10, billable: 1 } }));
      const r = await run(store, accountId, null, lines);
      expect(r.usageRows).toBe(600);
      expect(calls).toEqual([500, 100]);
      expect(await store.usageSince(0)).toHaveLength(600);
    });

    it("a usage write that fails is reported and leaves the grid imported", async () => {
      const { store, accountId } = await fresh();
      store.addUsage = async () => {
        throw new Error("timeout");
      };
      const r = await run(store, accountId, oldFile(), USAGE);
      expect(r).toMatchObject({ gridId: expect.any(Number), usageRows: 0, usageError: "timeout" });
      expect(await store.listGrids(accountId, { limit: 10 })).toHaveLength(1);
    });
  });
}

/**
 * `data/grid.json` as the CURRENT `feat/grid-terminal` code writes it: P&L fields, stop prices, `sig` on
 * stream fills, and holding inventory. Same range as `oldFile`; the buy at $99 filled (counter sell at
 * $100 resting), so the empty level is 1 and the grid holds 49 lots.
 */
const currentFile = (): GridState =>
  ({
    config: { symbol: "SOL", lower: 98, upper: 102, levels: 4, usdPerOrder: 50, stopBelow: 95, stopAbove: 105 },
    market: { tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, maxLeverage: 25, maintenanceFraction: 0.02 },
    levelTicks: [9800, 9900, 10000, 10100, 10200],
    sizeLots: 49,
    e0: 2,
    e: 1,
    resting: {
      0: { side: "buy", priceTicks: 9800, remainingLots: 49, counter: false },
      2: { side: "sell", priceTicks: 10000, remainingLots: 49, counter: true },
      3: { side: "sell", priceTicks: 10100, remainingLots: 49, counter: false },
      4: { side: "sell", priceTicks: 10200, remainingLots: 49, counter: false },
    },
    appliedSeqs: ["sigA:2"],
    roundTrips: 0,
    spreadUsd: 0,
    status: "running",
    haltReason: null,
    traderId: 7,
    startedAt: 1_700_000_000_000,
    basePositionLots: 0,
    haltKind: null,
    fills: [{ t: 1_700_000_100_000, side: "buy", priceTicks: 9900, lots: 49, counter: { side: "sell", priceTicks: 10000 }, sig: "sigA" }],
    cashUsd: -48.51,
    feesUsd: 0.004851,
    fundingUsd: -0.013,
    stoppedBy: null,
    closed: false,
  }) as unknown as GridState;

describe("after an import", () => {
  for (const [name, make] of stores) {
    it.skipIf(!make)(`a grid file of the current version, holding inventory, resumes on ${name} placing and cancelling nothing, and refuses a replay of its fill`, async () => {
      const h = await setup({ store: await make!() });
      const r = await importJson(h.store, { accountId: h.accountId, grid: currentFile(), usageLines: [], market: { ...SOL }, markTicks: MARK, now: NOW, budgetUsd: 50 });
      const sol = h.chain.markets.SOL!;
      sol.book = Object.values(currentFile().resting).map((o) => ({ side: o.side, priceTicks: o.priceTicks, remainingLots: o.remainingLots }));
      sol.position = 49;
      await h.mgr.resumeAll();
      const g = h.mgr.live()[0]!.state;
      expect([h.mgr.live().length, g.status, g.e, h.mgr.live()[0]!.id]).toEqual([1, "running", 1, r.gridId]);
      expect([sol.placed, sol.cancels]).toEqual([[], 0]);
      expect(sol.logs.join("\n")).not.toMatch(/HALT/);
      expect(g.config).toMatchObject({ stopBelow: 95, stopAbove: 105, marginBudgetUsd: expect.any(Number) });
      expect([g.cashUsd, g.feesUsd, g.fundingUsd, g.stoppedBy, g.closed]).toEqual([-48.51, 0.004851, -0.013, null, false]);
      expect(g.appliedSeqs).toContain("sigA:2");
      // the stream replays the pre-import fill: it is refused, nothing moves
      h.mgr.routeFill("SOL", { seq: "sigA:2", side: "buy", priceTicks: 9900, lots: 49, slot: h.chain.slot() + 1, positionAfterLots: 49 });
      await flush();
      expect(h.mgr.live()[0]!.state.e).toBe(1);
      expect(sol.placed).toEqual([]);
      h.mgr.close();
    });
  }

  it("the manager resumes the imported grid running and places nothing", async () => {
    const h = await setup();
    const r = await importJson(h.store, { accountId: h.accountId, grid: oldFile(), usageLines: [], market: { ...SOL }, markTicks: MARK, now: NOW, budgetUsd: 50 });
    // the chain shows what the old bot left: its four orders, no position
    const sol = h.chain.markets.SOL!;
    sol.book = Object.values(oldFile().resting).map((o) => ({ side: o.side, priceTicks: o.priceTicks, remainingLots: o.remainingLots }));
    sol.position = 0;
    await h.mgr.resumeAll();
    expect(h.mgr.live().map((g) => [g.id, g.state.status, g.state.e])).toEqual([[r.gridId, "running", 2]]);
    expect(sol.bookReads).toBeGreaterThan(0);
    expect(sol.placed).toEqual([]);
    expect(sol.cancels).toBe(0);
    expect(sol.logs.join("\n")).not.toMatch(/HALT/);
    h.mgr.close();
  });
});

describe("budgetReport (what npm run import-json prints of the budget)", () => {
  it("without --budget: the grid, the margin it needs, the smallest budget the margin check accepts, and what --budget means; refused", () => {
    const r = budgetReport(oldFile(), CURRENT, MARK, undefined);
    expect(r.refusal).toMatch(/^--budget is required for a running grid/);
    expect(r.lines).toEqual([
      "  SOL running, range 98–102 in 4 levels, mark $100.00",
      "  margin needed $3.98; the smallest budget the margin check accepts: $3.98",
      "  --budget <usd> is how much of the vault's Phoenix collateral this grid may use: Start's checks apply to it, it is set aside for the grid, and only the rest is free for other grids. It cannot be changed later.",
    ]);
    // at 1000x the liquidation rule asks for more than the margin needed
    expect(budgetReport(oldFile(), { ...CURRENT, maxLeverage: 1000 }, MARK, undefined).lines[1]).toBe("  margin needed $0.10; the smallest budget the margin check accepts: $2.01");
  });

  it("with --budget: the budget, the mark, margin needed, the margin Phoenix reserves, budget left and both estimated liquidation prices beside the range", () => {
    const r = budgetReport(oldFile(), CURRENT, MARK, 40);
    const m = gridMargin(r.state!, MARK, 40);
    expect(r.refusal).toBeNull();
    // budget left: $40 + the round trip's $0.49 − its $0.01 of fees; every figure is gridMargin's at the mark
    expect([m.requiredMarginUsd, m.initialMarginUsd, m.budgetLeftUsd, m.liqDown, m.liqUp].map((v) => v!.toFixed(2))).toEqual(["3.98", "3.92", "40.48", "58.36", "140.01"]);
    expect(r.lines).toEqual([
      "  SOL running, range 98–102 in 4 levels, mark $100.00",
      "  budget $40.00: margin needed $3.98, margin Phoenix reserves (est.) $3.92, budget left $40.48",
      "  Est. liq. price (this grid's budget): $58.36 / $140.01, beside the range 98–102",
    ]);
    expect(budgetReport(oldFile(), CURRENT, MARK, 3.5).refusal).toMatch(/^--budget \$3\.50 is refused: this grid needs \$3\.98/);
  });

  it("a stopped grid needs no budget", () => {
    expect(budgetReport(oldFile({ status: "stopped" }), CURRENT, MARK, undefined)).toEqual({ lines: [], refusal: null, state: null, largestUsd: null });
  });

  describe("the largest sensible budget: the account's equity − the grid's net P&L as the bot books it", () => {
    /** Ten round trips of $0.49 (realised profit $4.90 before fees), back at its starting level: no position. */
    const profitable = () => oldFile({ roundTrips: 10, spreadUsd: 4.9 });
    /** The same with one buy at $99 still held: 0.49 SOL long, Phoenix's virtual quote −$48.51. */
    const holding = () =>
      oldFile({
        roundTrips: 10,
        spreadUsd: 4.9,
        e: 1,
        resting: {
          0: { side: "buy", priceTicks: 9800, remainingLots: 49, counter: false },
          2: { side: "sell", priceTicks: 10000, remainingLots: 49, counter: true },
          3: { side: "sell", priceTicks: 10100, remainingLots: 49, counter: false },
          4: { side: "sell", priceTicks: 10200, remainingLots: 49, counter: false },
        },
      });

    for (const [what, file, position] of [
      ["a flat grid", profitable, { lots: 0, virtualQuoteUsd: 0 }],
      ["a grid holding inventory", holding, { lots: 49, virtualQuoteUsd: -48.51 }],
    ] as const) {
      it(`${what} imported with it: Free is $0 to the cent and there is no over-allocated finding, funding included`, async () => {
        // the vault's collateral holds the realised profit, net of the real fees and funding
        const collateralUsd = 1004.6;
        const equityUsd = collateralUsd + position.virtualQuoteUsd + (position.lots / 100) * 100;
        const account = { equityUsd, fundingUsd: -0.25, others: [] };
        const r = budgetReport(file(), CURRENT, MARK, undefined, account);
        const largest = r.largestUsd!;
        expect(largest).toBeGreaterThan(0);
        const { state } = prepareGrid(file(), CURRENT, MARK, largest, account);
        expect(state.fundingUsd).toBe(-0.25);
        const store = new MemoryStore();
        const acc = await store.ensureAccount({ vault: "v", trader: "t", signer: "s" });
        const imp = await importJson(store, { accountId: acc, grid: file(), usageLines: [], market: CURRENT, markTicks: MARK, budgetUsd: largest, account, now: NOW });
        const g = (await store.getGrid(imp.gridId!))!.state;
        const a = accountMargin([{ g, priceTicks: MARK, position }], collateralUsd);
        expect(a.freeUsd).toBeGreaterThanOrEqual(0);
        expect(a.freeUsd).toBeLessThan(0.01);
        expect(guard(a, [{ g, priceTicks: MARK, position }]).map((f) => f.kind)).not.toContain("over-allocated");
        // the old advice, the whole collateral, is short by the grid's net P&L
        const old = { ...g, config: { ...g.config, marginBudgetUsd: collateralUsd } };
        if (position.lots === 0) expect(guard(accountMargin([{ g: old, priceTicks: MARK, position }], collateralUsd), [{ g: old, priceTicks: MARK, position }]).map((f) => f.kind)).toContain("over-allocated");
      });
    }

    it("is equity − gridPnl's total at the same price", () => {
      const s = prepareGrid(profitable(), CURRENT, MARK, 100).state;
      const a = accountMargin([{ g: s, priceTicks: MARK, position: { lots: 0, virtualQuoteUsd: 0 } }], 1000);
      expect(largestBudgetUsd(s, MARK, 1000)).toBeCloseTo(100 + a.freeUsd, 9);
    });

    it("the report prints the net P&L, the largest budget and its formula; a budget above it is imported with a warning of what the page will show", () => {
      const account = { equityUsd: 1004.6, fundingUsd: -0.25, others: [] };
      const without = budgetReport(profitable(), CURRENT, MARK, undefined, account);
      const largest = without.largestUsd!;
      expect(without.lines).toContain(`  the largest budget that leaves Free at $0 (this the only grid and no other position): $${largest.toFixed(2)} = the account's equity on Phoenix $1004.60 − the grid's net P&L so far`);
      expect(without.lines.some((l) => /^ {2}the grid's net P&L so far, as the bot books it: \$[\d.]+ \(matched \$4\.90 − fees \$[\d.]+ \+ funding −\$0\.25 \+ floating [−$\d.]+ at the mark\)$/.test(l))).toBe(true);
      const over = budgetReport(profitable(), CURRENT, MARK, 1004, account);
      expect(over.refusal).toBeNull();
      expect(over.lines.at(-1)).toMatch(/^ {2}note: --budget \$1004\.00 is \$[\d.]+ above that: once the bot runs, the page shows Free at about −\$[\d.]+ with an over-allocated alert, and new grids are refused, until the account's equity grows by that much/);
      expect(budgetReport(profitable(), CURRENT, MARK, Math.floor(largest), account).lines.some((l) => l.startsWith("  note:"))).toBe(false);
    });

    it("with no account figures (Phoenix's trader view unreadable): the net P&L and the formula, without funding", () => {
      const r = budgetReport(profitable(), CURRENT, MARK, undefined, null);
      expect(r.largestUsd).toBeNull();
      expect(r.lines).toContain("  the largest budget that leaves Free at $0 (this the only grid and no other position) = the account's equity on Phoenix (portfolioValue in its trader view) − the grid's net P&L above; funding since the grid started is not in it (the bot reads it once it runs)");
    });

    it("with other positions on the account: the formula only, naming them", () => {
      const r = budgetReport(profitable(), CURRENT, MARK, undefined, { equityUsd: 1004.6, fundingUsd: 0, others: ["BTC"] });
      expect(r.largestUsd).toBeNull();
      expect(r.lines.some((l) => /you also hold BTC: its margin is set aside too, so the largest budget is less than the account's equity on Phoenix \(\$1004\.60\) − the grid's net P&L/.test(l))).toBe(true);
    });
  });
});

