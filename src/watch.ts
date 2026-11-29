import { type Alert, guardAlert } from "./alerts.js";
import type { Engine } from "./engine.js";
import { type GridState, gridPnl } from "./grid.js";
import type { AccountSnapshot } from "./account.js";
import { type Grid, type ManagerOptions, OCCUPYING, stateOf } from "./managed.js";
import type { PerpMarket } from "./phoenix/types.js";
import { type AccountMargin, type PricedGrid, accountMargin, guard as guardFn } from "./margin.js";
import type { FundingRow, Store } from "./store/store.js";
import type { WriteQueue } from "./store/writeQueue.js";

/** A grid as the watch sees it: `key` names it across runs (the manager's record), `id` is null until its row exists. */
export interface Watched extends PricedGrid { key: object; id: number | null; symbol: string }

/** The account's funding history is asked for at most this often. */
export const FUNDING_EVERY_MS = 60_000;
/**
 * Each read goes back this far before the newest stored row: an event Phoenix lists late, older than one
 * already stored, is still found (a row already stored is left as it is).
 */
const FUNDING_OVERLAP_MS = 3_600_000;
/** A failed funding read is logged at most this often. */
const FUNDING_LOG_EVERY_MS = 600_000;
/** A grid halting on an empty book within this long after a `margin-low` finding: its halt alert says Phoenix cancels. */
export const MARGIN_LOW_HALT_MS = 60_000;
/** A trade that moves a grid's total P&L by more than this share of its budget since the guard last ran runs it again. */
const GUARD_MOVE = 0.01;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The account-wide watch beside the grids: the account guard (`margin.ts`), funding rows and P&L snapshots.
 * Nothing here stops, cancels or halts anything, and nothing here throws or waits into a grid's fill, check or
 * stop: a failure is logged and goes no further.
 *
 * The guard's figures are the newest account read beside the grids as they stand. Between a fill and the next
 * read or book check, free is off in either direction by fill size × (the grid's price − the fill price). Fills
 * the read saw but the grid has not applied yet (a book check finding missed fills) can make that large, so while
 * any grid's check (or resume) is in flight the guard does not run on reads or prices: it runs once the check is
 * done, with both sides in step.
 */
export class AccountWatch {
  private alerts: Alert[] = [];
  /** By alert id, when its finding began. */
  private since = new Map<string, number>();
  /** By grid, its total P&L when the guard last ran. */
  private baseline = new WeakMap<object, number>();
  private guardError: string | null = null;
  /** The grids whose book check or resume is in flight. */
  private checking = new Set<object>();
  /** The last guard run that found `margin-low`, and whether the latest run still found it. */
  private lowAt: number | null = null;
  private lowNow = false;
  private funding: { inflight: Promise<void> | null; askedAt: number; ok: boolean; loggedAt: number } = { inflight: null, askedAt: Number.NEGATIVE_INFINITY, ok: false, loggedAt: Number.NEGATIVE_INFINITY };

  constructor(
    private readonly o: {
      store: Pick<Store, "addFunding" | "fundingSum" | "latestFundingAt" | "addPnlSnapshot">;
      accountId: number;
      writes: Pick<WriteQueue, "push">;
      /** Every grid of the manager, as of now. */
      grids(): Watched[];
      /** The newest collateral read, null before the first. */
      collateral(): number | null;
      /** The markets the store knows: funding of any other is not stored. */
      symbols(): string[];
      /** The account's funding events at or after `sinceMs` (Phoenix's funding history); absent: funding is not read. */
      fetchFunding?(sinceMs: number): Promise<FundingRow[]>;
      guard?: typeof guardFn;
      /** The guard's alerts changed. */
      changed(): void;
      print(line: string): void;
      now?(): number;
    },
  ) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  private error(what: string) {
    this.o.print(`${new Date(this.now()).toISOString()} [error] ${what}`);
  }

  /** The account's totals now (`accountMargin`), on the newest read (collateral 0 before it); `except`: one grid left out. */
  totals(except?: object): AccountMargin {
    return accountMargin(this.o.grids().filter((w) => w.key !== except), this.o.collateral() ?? 0);
  }

  /** The account's equity on Phoenix as the bot works it out, null before the first account read. */
  equity(): number | null {
    return this.o.collateral() === null ? null : this.totals().equityUsd;
  }

  /** The guard's alerts as of its last run. */
  list(): Alert[] {
    return this.alerts;
  }

  /** A `margin-low` finding held at its last run, or at any run in the last `MARGIN_LOW_HALT_MS`. */
  marginLowRecently(): boolean {
    return this.lowNow || (this.lowAt !== null && this.now() - this.lowAt <= MARGIN_LOW_HALT_MS);
  }

  /**
   * A grid's book check or resume (`p`, which never rejects) is in flight: the guard waits for it, then runs.
   * Returns `p`'s outcome.
   */
  during<T>(key: object, p: Promise<T>): Promise<T> {
    this.checking.add(key);
    return p.finally(() => {
      this.checking.delete(key);
      this.run(this.o.collateral(), true);
    });
  }

  /**
   * Runs the guard on the grids as they are now and `collateralUsd` (the newest read's). Not while a grid's check
   * is in flight (`during`), unless `afterCheck`. Never throws.
   */
  run(collateralUsd: number | null = this.o.collateral(), afterCheck = false): void {
    if (collateralUsd === null || (!afterCheck && this.checking.size > 0)) return;
    try {
      const grids = this.o.grids();
      const a = accountMargin(grids, collateralUsd);
      const findings = (this.o.guard ?? guardFn)(a, grids);
      const now = this.now();
      const out: Alert[] = [];
      for (const f of findings) {
        const w = f.kind === "grid-over-budget" ? grids[f.gridIndex] : undefined;
        const grid = w && w.id !== null ? { id: w.id, symbol: w.symbol, budgetUsd: w.g.config.marginBudgetUsd ?? 0 } : null;
        const id = f.kind === "grid-over-budget" ? `grid-over-budget:${grid?.id}` : f.kind;
        const alert = guardAlert(f, a, grid, this.since.get(id) ?? now);
        if (alert) out.push(alert);
      }
      this.lowNow = findings.some((f) => f.kind === "margin-low");
      if (this.lowNow) this.lowAt = now;
      for (const w of grids) if (w.priceTicks !== null) this.baseline.set(w.key, gridPnl(w.g, w.priceTicks).totalUsd);
      this.since = new Map(out.map((x) => [x.id, x.at ?? now]));
      this.guardError = null;
      const before = JSON.stringify(this.alerts);
      this.alerts = out;
      if (JSON.stringify(out) !== before) this.o.changed();
    } catch (e) {
      if (this.guardError !== msg(e)) this.error(`account guard: ${msg(e)}`);
      this.guardError = msg(e);
    }
  }

  /** A trade priced a grid: the guard runs again once its total P&L moved more than 1% of its budget since the last run. Never throws. */
  priced(key: object, g: GridState | null, priceTicks: number): void {
    try {
      const budget = g?.config.marginBudgetUsd;
      if (!g || budget === undefined || !(budget > 0)) return;
      const base = this.baseline.get(key);
      if (base === undefined || Math.abs(gridPnl(g, priceTicks).totalUsd - base) > GUARD_MOVE * budget) this.run();
    } catch (e) {
      if (this.guardError !== msg(e)) this.error(`account guard: ${msg(e)}`);
      this.guardError = msg(e);
    }
  }

  /**
   * A grid's funding since `sinceMs` (its start), from the stored rows. Funding is per market, so on a market where
   * you held a position before the grid started, that position's funding is counted with the grid's.
   * The history is read first, at most once a
   * minute for the whole account. Null while the latest read failed (the grid's figure is left as it is).
   */
  async fundingSince(symbol: string, sinceMs: number): Promise<number | null> {
    await this.readFunding();
    if (!this.funding.ok) return null;
    return this.o.store.fundingSum(this.o.accountId, symbol, sinceMs, null);
  }

  /** Never rejects. */
  private readFunding(): Promise<void> {
    const f = this.funding;
    if (f.inflight) return f.inflight;
    if (!this.o.fetchFunding || this.now() - f.askedAt < FUNDING_EVERY_MS) return Promise.resolve();
    f.askedAt = this.now();
    f.inflight = (async () => {
      // the first read after the import: no rows yet, so from the oldest grid's start
      const latest = await this.o.store.latestFundingAt(this.o.accountId);
      const since = latest !== null ? latest - FUNDING_OVERLAP_MS : this.oldestStart();
      if (since !== null) {
        const known = new Set(this.o.symbols());
        const rows = (await this.o.fetchFunding!(since)).filter((r) => known.has(r.symbol));
        if (rows.length) await this.o.store.addFunding(this.o.accountId, rows);
      }
      f.ok = true;
    })()
      .catch((e: unknown) => {
        f.ok = false;
        if (this.now() - f.loggedAt < FUNDING_LOG_EVERY_MS) return;
        f.loggedAt = this.now();
        this.error(`could not read Phoenix's funding history (the grids' funding figures stay as they are): ${msg(e)}`);
      })
      .finally(() => {
        f.inflight = null;
      });
    return f.inflight;
  }

  private oldestStart(): number | null {
    const starts = this.o.grids().map((w) => w.g.startedAt);
    return starts.length ? Math.min(...starts) : null;
  }

  /** The price a grid's P&L is marked at; null when there is none or it can't be read. */
  markOf(g: Grid): number | null {
    try {
      return g.engine.state().markTicks;
    } catch {
      return null;
    }
  }

  /** A stopped grid leaves the manager (after its close, if any): its last P&L snapshot. */
  stopped(g: Grid): void {
    const s = g.engine.current();
    if (s) this.snapshot(g.id, s, this.markOf(g));
  }

  /**
   * Called on every change: a grid that halted because none of its orders were on the book is marked once
   * (`marginLowHalt`) with whether the account's margin was low then; any other status clears the mark.
   */
  noteHalt(g: Grid): void {
    const s = stateOf(g);
    if (s?.status !== "halted") g.marginLowHalt = null;
    else if (g.marginLowHalt === null) g.marginLowHalt = s.haltKind === "book" && this.marginLowRecently();
  }

  /** A P&L snapshot of the grid at `priceTicks`, through the write queue. Nothing without a row or a price. Never throws. */
  snapshot(id: number | null, g: GridState, priceTicks: number | null): void {
    if (id === null || priceTicks === null) return;
    try {
      const at = this.now();
      const pnl = gridPnl(g, priceTicks);
      this.o.writes.push("a P&L snapshot", () => this.o.store.addPnlSnapshot(id, at, priceTicks, pnl));
    } catch (e) {
      this.error(`grid #${id}: could not take a P&L snapshot: ${msg(e)}`);
    }
  }
}

/**
 * The manager's starting, running and halted grids as the watch sees them, each with its market's position in
 * `account` (none before the first read; a market not in it holds none). A failed resume has no price.
 */
export function watched(grids: Grid[], account: AccountSnapshot | null, markets: PerpMarket[]): Watched[] {
  return grids.flatMap((g) => {
    const s = stateOf(g);
    if (!s || !OCCUPYING.includes(s.status)) return [];
    const m = markets.find((x) => x.symbol === g.symbol) ?? g.market;
    const position = account && m ? (account.positions.get(m.assetId) ?? { lots: 0, virtualQuoteUsd: 0 }) : null;
    return [{ key: g, id: g.id, symbol: g.symbol, g: s, priceTicks: g.failed ? null : g.engine.state().markTicks, position }];
  });
}

/**
 * What a grid's feed drives: its engine, the watch told of each trade's price (after the engine had it) and of
 * each finished book check (a P&L snapshot of a running grid). The watch's part never throws into the feed.
 */
export function watchedEngine(w: AccountWatch, g: Grid): Pick<Engine, "onFill" | "onPrice" | "check"> {
  const e = g.engine;
  return {
    onFill: (f) => e.onFill(f),
    onPrice: (symbol, priceTicks) => {
      e.onPrice(symbol, priceTicks);
      w.priced(g, e.current(), priceTicks);
    },
    check: () =>
      w.during(g, e.check()).then(() => {
        const s = e.current();
        if (s?.status === "running") w.snapshot(g.id, s, w.markOf(g));
      }),
  };
}

/** The manager's watch over `grids()`: its guard runs after every good account read (a grid's or the periodic one). */
export function accountWatch(o: ManagerOptions, grids: () => Grid[], print: (line: string) => void): AccountWatch {
  const w = new AccountWatch({
    ...o,
    grids: () => watched(grids(), o.account.last(), o.markets()),
    collateral: () => o.account.last()?.collateralUsd ?? null,
    symbols: () => o.markets().map((m) => m.symbol),
    changed: () => o.hub.changed(),
    print,
  });
  o.account.onRead((a) => w.run(a.collateralUsd));
  return w;
}
