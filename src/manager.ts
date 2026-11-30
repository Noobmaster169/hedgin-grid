import type { Alert, Alerts } from "./alerts.js";
import { type CloseResult, Engine, type EngineDeps } from "./engine.js";
import type { TxStatus } from "./chain/send.js";
import type { MarketFeed } from "./feed.js";
import type { GridConfig, GridState } from "./grid.js";
import { type DepsHost, FOLLOWED, type Grid, type GridView, type ManagerOptions, OCCUPYING, haltedPriced, haltedWithStops, STILL_STARTING, gridDeps, gridView, msg, starting, stateOf } from "./managed.js";
import { type Found, type RepairHost, clearOrphan, closeExtras, settleOpenTxs } from "./repair.js";
import { type ResumeHost, closeFailed, resumeLate, resumed, retryResume } from "./resume.js";
import type { PerpMarket } from "./phoenix/types.js";
import type { StoredGrid } from "./store/store.js";
import type { AccountMargin } from "./margin.js";
import type { MarketTrade, StreamFill, StreamStatus } from "./stream.js";
import type { AccountWatch } from "./watch.js";
import { accountWatch, feedFor, haltedTrades } from "./watched.js";

export type { ChainDeps, GridNote, GridView } from "./managed.js";

/**
 * Every grid of the account, one per market. Owns their engines (one per grid, for its whole life) and
 * their market feeds (one per starting or running grid), and keeps the fill stream on exactly the markets
 * those follow and the halted grids' (for their price only). Starts run one at a time. A grid's trouble stays its own: what one grid's engine, feed or
 * deps throw is logged against that grid and reaches no other.
 */
export class GridManager {
  private grids: Grid[] = [];
  /** Starts and engine-less closes, one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private streamKey = "[]";
  private streamStatus: StreamStatus = "connecting";
  private resuming = false;
  private closed = false;
  /** By grid id, what `settleOpenTxs` found: its highest confirmed slot, whether a transaction is still unknown, and how long it waits. */
  private found: Found = new Map();

  /** The account guard, funding rows and P&L snapshots (`watch.ts`). */
  private readonly watch: AccountWatch;

  constructor(private readonly o: ManagerOptions) {
    this.watch = accountWatch(o, () => this.grids, (line) => this.print(line));
  }

  private print(line: string) {
    (this.o.print ?? console.log)(line);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private status(g: Grid) {
    return stateOf(g)?.status;
  }

  private create(symbol: string, stored: StoredGrid | null): Grid {
    const m = this.o.markets().find((x) => x.symbol === symbol);
    const g: Grid = { id: stored?.id ?? null, symbol, market: m ?? null, engine: null as unknown as Engine, feed: null, stored, liveExists: false, ending: false, waiting: null, resuming: false, closing: false, failed: false, chain: null, viewError: null, pushError: null, ambiguousAt: null,
      // loaded already halted: it halted before this process, and the account's margin now says nothing of why
      marginLowHalt: stored?.state.status === "halted" ? false : null };
    g.engine = new Engine(this.deps(g));
    return g;
  }

  private deps(g: Grid): EngineDeps {
    const host: DepsHost = {
      ...this.o,
      chain: (gridId, market) => this.o.engineDeps(g.symbol, gridId, market),
      marketOf: () => this.marketOf(g),
      // a grid's Start: what the others' budgets and the positions outside the grids hold, of the account's equity, from one set of numbers
      funds: (symbol, markUsd) => this.watch.funds(g, symbol, markUsd),
      ...(this.o.fetchFunding ? { funding: (s: string, since: number) => this.watch.fundingSince(s, since) } : {}),
      event: (kind, message, t) => this.event(g, kind, message, t),
      raise: (kind, message) => this.raise(kind, message, g),
      sync: () => this.sync(),
    };
    return gridDeps(host, g);
  }

  private marketOf(g: Grid): PerpMarket {
    const m = this.o.markets().find((x) => x.symbol === g.symbol) ?? g.market;
    if (!m) throw new Error(`unknown market ${g.symbol}`);
    return m;
  }

  /** A line of the grid's log: printed, and stored as its event once its row exists. */
  private event(g: { id: number | null; symbol: string }, kind: string, message: string, t = Date.now()) {
    this.print(`${new Date(t).toISOString()} [${kind}] ${g.symbol} #${g.id ?? "-"}: ${message}`);
    const id = g.id;
    if (id !== null) this.o.writes.push("a log line", () => this.o.store.addEvent(id, kind, message, t));
  }

  private raise(kind: Parameters<Alerts["raise"]>[0], message: string, g: { id: number | null }) {
    void this.o.alerts.raise(kind, message, Date.now(), g.id ?? undefined).then(() => this.o.hub.changed());
  }

  /**
   * The account's totals now (`accountMargin` on the newest read; `read`: false before the first, collateral then 0),
   * and the positions outside the grids (`priced`: false when Phoenix's mark for it could not be read).
   */
  accountTotals(): { margin: AccountMargin; read: boolean; outside: { symbol: string; lots: number; priced: boolean }[] } {
    const margin = this.watch.totals();
    const unpriced = new Set(margin.outsideUnpriced);
    const outside = this.watch.outside().map((p) => ({ symbol: p.symbol, lots: p.lots, priced: !unpriced.has(p.symbol) }));
    return { margin, read: this.o.account.last() !== null, outside };
  }

  /** What the starting, running and halted grids' budgets hold now: each one's budget left (`accountMargin`). */
  allocated(): number {
    return this.watch.totals().allocatedUsd;
  }

  /**
   * Brings feeds and the stream in line with the grids' statuses: a starting or running grid with a row has
   * a feed and its market on the stream; a halted one with a stop price too (its periodic check watches the stop
   * prices with the stream down); any other halted one only its market on the stream (for its price); any other
   * has neither. A stopped grid is dropped once its engine is
   * idle. Never throws.
   */
  private sync() {
    for (const g of this.grids) this.watch.noteHalt(g);
    if (this.resuming || this.closed) return;
    try {
      const want = this.grids.filter((g) => g.id !== null && !g.waiting && !g.failed && (FOLLOWED.includes(this.status(g)) || haltedWithStops(g)));
      for (const g of this.grids) {
        if (g.feed && !want.includes(g)) {
          g.feed.close();
          g.feed = null;
        }
        if (this.status(g) === "stopped" && !g.ending) {
          g.ending = true;
          void g.engine.idle().then(() => this.drop(g));
        }
      }
      // market i of n checks first at i × period ÷ n (counted when its feed is created)
      const added = want.filter((g) => !g.feed);
      const before = want.length - added.length;
      added.forEach((g, j) => {
        g.feed = feedFor(this.watch, this.o, g, Math.round(((before + j) * this.o.bookCheckMs) / want.length), (m) => this.event(g, "error", m));
      });
      // a halted grid keeps its market on the stream (with no stop price: no feed, no checks): its trades keep its price current
      const subs = [...want, ...this.grids.filter((g) => haltedPriced(g) && !want.includes(g))].flatMap((g) => (g.market ? [{ symbol: g.symbol, orderbook: g.market.marketPubkey }] : []));
      const key = JSON.stringify(subs);
      if (key !== this.streamKey) {
        this.streamKey = key;
        this.o.stream.setMarkets(subs);
        this.o.hub.setStream(subs.length ? this.streamStatus : "off");
      }
      // the server applies a new filter a moment later: a fill in that gap is found by this check
      for (const g of added) g.feed?.checkSoon();
    } catch (e) {
      this.print(`${new Date().toISOString()} [error] grid manager: ${msg(e)}`);
    }
  }

  private drop(g: Grid) {
    // seen stopped in memory, but its save failed and the engine put it back: it runs on
    if (this.status(g) !== "stopped") {
      g.ending = false;
      this.sync();
      return;
    }
    g.feed?.close();
    this.grids = this.grids.filter((x) => x !== g);
    this.watch.stopped(g);
    this.sync();
    this.o.hub.changed();
  }

  /** Every grid stored as starting, running or halted gets its engine back and a check; then the stream follows the running and halted ones (the halted ones for their price only). */
  resumeAll(): Promise<void> {
    return this.serial(() => this.resumeNow());
  }

  private async resumeNow(): Promise<void> {
    const rows = await closeExtras(this.host(), await this.o.store.loadGrids(this.o.accountId, ["starting", "running", "halted"]));
    const found = this.found;
    this.found = new Map();
    // a transaction of the grid found confirmed at startup: its first check reads no older than it
    const raised = rows.map((r) => ({ ...r, sync: { ...r.sync, txSlot: Math.max(r.sync.txSlot, found.get(r.id)?.txSlot ?? 0) } }));
    const gs = raised.map((r) => this.create(r.state.config.symbol, r));
    this.grids.push(...gs);
    const late = gs.filter((g) => found.get(g.id!)?.unknown);
    // marked waiting before the others' resume is awaited: never listed with no state and not waiting
    const waits = late.map((g) => resumeLate(this.resumeHost(), g, found.get(g.id!)!.waitMs));
    const now = gs.filter((g) => !late.includes(g));
    for (const g of now) g.resuming = true;
    this.resuming = true;
    try {
      // each resume never rejects; their checks share the account read
      await Promise.all(now.map((g) => this.watch.during(g, g.engine.resume()).finally(() => resumed(this.resumeHost(), g))));
    } finally {
      this.resuming = false;
      this.sync();
      for (const begin of waits) begin();
    }
  }

  /** What a late or failed resume (`resume.ts`) may use of this manager. */
  private resumeHost(): ResumeHost {
    return {
      ...this.o,
      closed: () => this.closed,
      event: (g, kind, message) => this.event(g, kind, message),
      sync: () => this.sync(),
      remove: (g) => void (this.grids = this.grids.filter((x) => x !== g)),
      changed: () => this.o.hub.changed(),
      during: (g, p) => this.watch.during(g, p),
    };
  }

  /** At startup, before `resumeAll`: the transactions left open are looked up and settled (see `repair.ts`). */
  async settleOpenTxs(status: (sigs: string[]) => Promise<(TxStatus | null)[]>): Promise<void> {
    this.found = await settleOpenTxs(this.o.store, this.o.accountId, status, (m) => this.print(`${new Date().toISOString()} [startup] ${m}`));
  }

  start(cfg: GridConfig): Promise<{ ok: true; id: number } | { error: string }> {
    return this.serial(() => this.startNow(cfg));
  }

  private async startNow(cfg: GridConfig): Promise<{ ok: true; id: number } | { error: string }> {
    const sym = cfg.symbol;
    const m = this.o.markets().find((x) => x.symbol === sym);
    if (!m) return { error: `unknown market ${sym}` };
    if (!m.active) return { error: `market ${sym} is not active` };
    const here = this.grids.find((g) => g.symbol === sym);
    if (here?.ending) return { error: `the ${sym} grid is still stopping; try again in a moment` };
    if (here && this.status(here) === "halted") return { error: `clear the halted ${sym} grid first (Stop cancels its orders and lets you close or keep the position)` };
    if (here) return { error: `a grid is already running on ${sym}; stop it first` };
    const n = this.grids.filter((g) => !g.ending && OCCUPYING.includes(this.status(g))).length;
    if (n >= this.o.maxGrids) return { error: `${n} grid${n > 1 ? "s are" : " is"} live, the most allowed (maxGrids); stop one first` };
    const g = this.create(sym, null);
    this.grids.push(g);
    let r: { ok: true } | { error: string };
    try {
      r = await g.engine.start(cfg);
    } catch (e) {
      r = { error: msg(e) };
    }
    if (!g.engine.current()) this.grids = this.grids.filter((x) => x !== g);
    this.sync();
    if ("ok" in r) return { ok: true, id: g.id! };
    return g.liveExists ? clearOrphan(this.host(), sym) : r;
  }

  /** What the repairs (`repair.ts`) may use of this manager. */
  private host(): RepairHost {
    return {
      store: this.o.store,
      accountId: this.o.accountId,
      runs: (id) => this.grids.some((g) => g.id === id),
      open: (row) => {
        const g = this.create(row.state.config.symbol, row);
        return {
          engine: g.engine,
          adopt: () => {
            this.grids.push(g);
            this.sync();
          },
        };
      },
      event: (g, kind, message) => this.event(g, kind, message),
      raise: (kind, message, g) => this.raise(kind, message, g),
      print: (line) => this.print(line),
    };
  }

  async stop(id: number, opts: { close?: boolean }): Promise<{ ok: true; closed?: CloseResult } | { error: string; status: 404 | 409 }> {
    const g = this.grids.find((x) => x.id === id);
    if (!g) return { error: `no live grid ${id}`, status: 404 };
    // nothing is reported done for a grid whose engine holds no state: try again once it has
    if (starting(g)) return { error: STILL_STARTING, status: 409 };
    if (g.failed) {
      await retryResume(this.resumeHost(), g);
      if (g.failed) return { error: `grid #${id} could not be loaded (see the log); Close position cancels its orders and closes the position`, status: 409 };
    }
    try {
      return await g.engine.stop(opts);
    } finally {
      this.sync();
    }
  }

  /** Flattens the whole position on a market: through its grid's engine when it has one, else an engine of its own. */
  closePosition(symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }> {
    if (!this.o.markets().some((m) => m.symbol === symbol)) return Promise.resolve({ status: 400, error: `unknown market ${symbol}` });
    const here = () => this.grids.find((g) => g.symbol === symbol);
    const g = here();
    if (g && starting(g)) return Promise.resolve({ status: 409, error: STILL_STARTING });
    if (g?.failed) return closeFailed(this.resumeHost(), g, symbol);
    if (g) return g.engine.closePosition(symbol);
    // one at a time with Starts, so a Start on this market never runs beside it
    return this.serial(() => (here() ?? this.create(symbol, null)).engine.closePosition(symbol));
  }

  /**
   * Every live or halted grid, oldest first. One grid's view that cannot be computed is listed with no P&L
   * and no margin (its error stored once as its event); the others are not affected.
   */
  live(): GridView[] {
    return this.grids.flatMap((g) => gridView(g, (m) => this.event(g, "error", m)) ?? []).sort((a, b) => a.id - b.id);
  }

  /** The account guard's alerts as of its last run. */
  guardAlerts(): Alert[] {
    return this.watch.list();
  }

  /** The state push could not build this grid's entry (its stored state is malformed): its event, once until the error changes. */
  pushFailed(id: number, message: string): void {
    const g = this.grids.find((x) => x.id === id);
    if (g && g.pushError !== message) this.event(g, "error", `could not show the grid on the page: ${(g.pushError = message)}`);
  }

  private feedOf(symbol: string): MarketFeed | null {
    return this.grids.find((g) => g.symbol === symbol && g.feed)?.feed ?? null;
  }

  routeFill(symbol: string, f: StreamFill): void {
    this.feedOf(symbol)?.onFill(f);
  }

  /** Trades go to the market's feed, or to its halted grid's price (and the page), which nothing else of a trade reaches. */
  routeTrades(symbol: string, t: MarketTrade[]): void {
    const feed = this.feedOf(symbol);
    if (feed) return feed.onTrades(t);
    const g = this.grids.find((x) => x.symbol === symbol && haltedPriced(x));
    if (g) haltedTrades(this.watch, g, t, (m) => this.event(g, "error", m), () => this.o.hub.addTrades(symbol, t));
  }

  /**
   * A transaction touched several orderbooks, these followed: none of its fills were applied; each market's check
   * finds them. Each market's grid remembers when (by its own clock), so those fills raise no `missed-while-live`.
   */
  ambiguous(symbols: string[]): void {
    for (const g of this.grids) {
      if (!symbols.includes(g.symbol)) continue;
      try {
        g.ambiguousAt = g.chain?.now() ?? Date.now();
      } catch {
        g.ambiguousAt = Date.now();
      }
    }
    for (const s of symbols) this.feedOf(s)?.checkSoon();
  }

  /** The stream (re)connected: every followed market checks at once. */
  connected(): void {
    for (const g of this.grids) g.feed?.onConnect();
  }

  /** The stream's status, shown while it follows any market ("off" while none). */
  setStreamStatus(st: StreamStatus): void {
    this.streamStatus = st;
    if (this.streamKey !== "[]") this.o.hub.setStream(st);
  }

  /** Shutting down: every feed's timers stop; nothing more is checked. */
  close(): void {
    this.closed = true;
    for (const g of this.grids) {
      g.feed?.close();
      g.feed = null;
    }
  }
}
