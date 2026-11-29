import type { AccountReader } from "./account.js";
import type { Alerts } from "./alerts.js";
import { type CloseResult, Engine, type EngineDeps, type EngineView, type LogKind } from "./engine.js";
import type { TxStatus } from "./chain/send.js";
import { MarketFeed, type SetTimer } from "./feed.js";
import type { GridConfig, GridPnl, GridState } from "./grid.js";
import type { LiveHub } from "./live.js";
import { type Found, type RepairHost, clearOrphan, closeExtras, settleOpenTxs } from "./repair.js";
import { type GridMargin, allocatedUsd, gridMargin } from "./margin.js";
import type { PerpMarket } from "./phoenix/types.js";
import { LiveGridExists, type Store, type StoredGrid } from "./store/store.js";
import type { WriteQueue } from "./store/writeQueue.js";
import type { FillStream, MarketTrade, StreamFill, StreamStatus } from "./stream.js";

/** A live or halted grid as the API shows it. `log`: its engine's log lines, oldest first. */
/**
 * `resumeFailed`: its resume finished with no state (an unreadable row, a store that did not answer): listed
 * with its stored state, unmanaged, until its Stop resumes it or Close position closes it.
 */
/**
 * `note`, for the page: `resuming` while its resume waits or runs (Stop answers "still starting up"),
 * `resume-failed` once its resume failed, `view-error` when its P&L or margin could not be computed (it runs on).
 * Absent otherwise.
 */
export type GridNote = "resuming" | "resume-failed" | "view-error";
export interface GridView { id: number; state: GridState; pnl: GridPnl | null; margin: GridMargin | null; view: EngineView; log: { t: number; kind: LogKind; msg: string }[]; resumeFailed: boolean; note?: GridNote }
/** What `main` builds for one market: everything of `EngineDeps` that reaches the chain. The manager adds the rest. */
export type ChainDeps = Omit<EngineDeps, "save" | "load" | "readPosition" | "allocated" | "requestCheck" | "log" | "alert" | "missedFills" | "changed">;

/** One grid this process runs: its engine for its whole life, and its feed while it starts or runs. */
interface Grid {
  /** Null until its first save created its row. */
  id: number | null;
  symbol: string;
  /** Its market as it was when the grid was created or resumed: used when a refreshed list no longer has it. */
  market: PerpMarket | null;
  engine: Engine;
  feed: MarketFeed | null;
  /** The stored grid it resumes (null for a new one). */
  stored: StoredGrid | null;
  /** Its first save found another live grid on the market. */
  liveExists: boolean;
  /** Stopped: dropped once its engine finished what it had queued (a close). */
  ending: boolean;
  /**
   * Resumed late (a transaction of it still unknown at startup): settles once its delayed resume finished.
   * Meanwhile it holds its market and is listed as stored, with no feed and off the stream.
   */
  waiting: Promise<void> | null;
  /** Its resume (or a retry of it) is in flight. */
  resuming: boolean;
  /**
   * Its resume finished and its engine holds no state: listed with its stored state, no feed, its market
   * held. Stop retries the resume; Close position closes the market through the engine and stops the row.
   */
  failed: boolean;
  /** Its chain deps (Close position on a failed resume cancels through them). */
  chain: ChainDeps | null;
  /** The last error computing its view for the API (logged once until it changes). */
  viewError: string | null;
}

const OCCUPYING: readonly (GridState["status"] | undefined)[] = ["starting", "running", "halted"];
const FOLLOWED: readonly (GridState["status"] | undefined)[] = ["starting", "running"];
/** How long a grid with a transaction still unknown at startup waits before its first check. */
const UNKNOWN_TX_WAIT_MS = 2_000;
const STILL_STARTING = "the grid is still starting up; try again in a moment";
const EMPTY_VIEW: EngineView = { midTicks: null, positionLots: null, collateralUsd: null, at: null };
const realTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Every grid of the account, one per market. Owns their engines (one per grid, for its whole life) and
 * their market feeds (one per starting or running grid), and keeps the fill stream on exactly the markets
 * those follow. Starts run one at a time. A grid's trouble stays its own: what one grid's engine, feed or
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
  /** By grid id, what `settleOpenTxs` found: its highest confirmed slot, and whether a transaction is still unknown. */
  private found: Found = new Map();

  constructor(
    private readonly o: {
      store: Store;
      accountId: number;
      markets(): PerpMarket[];
      maxGrids: number;
      /** `market()`: the market as the current list has it, else as the grid was created with; throws only when neither knows it. */
      /** `gridId()`: the grid's row id, null until its first save created it (its sends are then not recorded). */
      engineDeps(symbol: string, gridId: () => number | null, market: () => PerpMarket): ChainDeps;
      stream: FillStream;
      account: AccountReader;
      hub: LiveHub;
      bookCheckMs: number;
      alerts: Pick<Alerts, "raise">;
      /** Where log lines are written to the store, off the engines' paths. */
      writes: Pick<WriteQueue, "push">;
      soonMs?: number;
      setTimer?: SetTimer;
      /** One line of output (stdout by default). */
      print?(line: string): void;
    },
  ) {}

  private print(line: string) {
    (this.o.print ?? console.log)(line);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The grid's state: its engine's, or the stored one while its resume waits. */
  private stateOf(g: Grid): GridState | null {
    return g.engine.current() ?? (g.waiting || g.failed ? (g.stored?.state ?? null) : null);
  }

  private status(g: Grid) {
    return this.stateOf(g)?.status;
  }

  private create(symbol: string, stored: StoredGrid | null): Grid {
    const m = this.o.markets().find((x) => x.symbol === symbol);
    const g: Grid = { id: stored?.id ?? null, symbol, market: m ?? null, engine: null as unknown as Engine, feed: null, stored, liveExists: false, ending: false, waiting: null, resuming: false, failed: false, chain: null, viewError: null };
    g.engine = new Engine(this.deps(g));
    return g;
  }

  private deps(g: Grid): EngineDeps {
    const { store, accountId, account, hub } = this.o;
    const mine = (s: string) => {
      if (s !== g.symbol) throw new Error(`the ${g.symbol} grid asked about ${s}`);
    };
    const chain = this.o.engineDeps(g.symbol, () => g.id, () => this.marketOf(g));
    g.chain = chain;
    return {
      ...chain,
      save: async (s, sync) => {
        if (g.id !== null) return store.saveGrid(g.id, s, sync);
        try {
          g.id = await store.createGrid(accountId, s, sync);
        } catch (e) {
          if (e instanceof LiveGridExists) g.liveExists = true;
          throw e;
        }
      },
      // a transaction of this grid found confirmed at startup: its first check reads no older than it
      load: async () => (g.stored ? { state: g.stored.state, sync: g.stored.sync } : null),
      // every position read of every grid is the account's one shared read
      readPosition: async (s, minSlot) => {
        mine(s);
        const { assetId } = this.marketOf(g);
        const a = await account.read(minSlot);
        return { positionLots: a.positions.get(assetId) ?? 0, collateralUsd: a.collateralUsd, slot: a.slot };
      },
      // a grid's Start is checked against what the other grids hold
      allocated: () => this.allocated() - this.share(g),
      requestCheck: () => g.feed?.checkSoon(),
      log: (l) => this.event(g, l.kind, l.msg, l.t),
      alert: (kind, message) => this.raise(kind, message, g),
      // missed during an outage is expected; missed while the stream was live means it can't read some fills
      missedFills: (n, since) => {
        const live = hub.live();
        if (live.stream !== "live" || live.streamSince > since) return;
        this.raise("missed-while-live", `The book check found ${n} fill${n > 1 ? "s" : ""} on ${g.symbol} the fill stream did not report, although it was live the whole time. Phoenix may have a fill format the bot can't read yet; the grid stays correct through book checks (up to 5 min late).`, g);
      },
      changed: () => {
        hub.changed();
        this.sync();
      },
    };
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

  /** A starting or running grid's claim on the collateral; 0 for the others. */
  private share(g: Grid): number {
    const s = this.stateOf(g);
    return s && FOLLOWED.includes(s.status) ? allocatedUsd(s) : 0;
  }

  allocated(): number {
    return this.grids.reduce((a, g) => a + this.share(g), 0);
  }

  /**
   * Brings feeds and the stream in line with the grids' statuses: a starting or running grid with a row has
   * a feed and its market on the stream; any other has neither. A stopped grid is dropped once its engine is
   * idle. Never throws.
   */
  private sync() {
    if (this.resuming || this.closed) return;
    try {
      const want = this.grids.filter((g) => g.id !== null && !g.waiting && !g.failed && FOLLOWED.includes(this.status(g)));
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
        const engine = g.engine;
        g.feed = new MarketFeed({
          symbol: g.symbol,
          engine,
          checkEveryMs: this.o.bookCheckMs,
          offsetMs: Math.round(((before + j) * this.o.bookCheckMs) / want.length),
          soonMs: this.o.soonMs,
          setTimer: this.o.setTimer,
          onTrades: (t) => this.o.hub.addTrades(g.symbol, t),
          log: (m) => this.event(g, "error", m),
        });
      });
      const subs = want.flatMap((g) => (g.market ? [{ symbol: g.symbol, orderbook: g.market.marketPubkey }] : []));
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
    this.sync();
    this.o.hub.changed();
  }

  /** Every grid stored as starting, running or halted gets its engine back and a check; then the stream follows the running ones. */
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
    const waits = late.map((g) => this.resumeLate(g));
    const now = gs.filter((g) => !late.includes(g));
    for (const g of now) g.resuming = true;
    this.resuming = true;
    try {
      // each resume never rejects; their checks share the account read
      await Promise.all(now.map((g) => g.engine.resume().finally(() => this.resumed(g))));
    } finally {
      this.resuming = false;
      this.sync();
      for (const begin of waits) begin();
    }
  }

  /**
   * A grid with a transaction still unknown at startup resumes a moment later, off the queue: by then that
   * transaction has landed (its check reads at the current slot) or the next periodic check finds it. A
   * throw is logged against the grid and goes no further. Marks it waiting at once; its wait starts when
   * the returned function is called.
   */
  private resumeLate(g: Grid): () => void {
    let begin: () => void = () => undefined;
    const gate = new Promise<void>((r) => (begin = r));
    g.waiting = gate
      .then(() => new Promise<void>((r) => (this.o.setTimer ?? realTimer)(r, UNKNOWN_TX_WAIT_MS)))
      .then(() => (this.closed ? undefined : g.engine.resume()))
      .catch((e) => this.event(g, "error", `resume failed: ${msg(e)}`))
      .finally(() => {
        if (!this.closed) this.resumed(g);
        g.waiting = null;
        this.sync();
        this.o.hub.changed();
      });
    return begin;
  }

  /** A resume (or its retry) finished: with no state in its engine, the grid is a failed resume. */
  private resumed(g: Grid) {
    g.resuming = false;
    const failed = g.engine.current() === null;
    if (failed && !g.failed) this.event(g, "error", `grid #${g.id} could not be loaded; its orders are not managed until its Stop loads it or Close position closes it`);
    g.failed = failed;
  }

  /**
   * Stop on a failed resume: the row is read again (what the store holds now) and the engine resumes it once
   * more. The grid is a failed resume still when that leaves its engine with no state.
   */
  private async retryResume(g: Grid): Promise<void> {
    g.resuming = true;
    try {
      const row = await this.o.store.getGrid(g.id!);
      // a transaction found confirmed at startup still raises its first check
      if (row) g.stored = { ...row, sync: { ...row.sync, txSlot: Math.max(row.sync.txSlot, g.stored?.sync.txSlot ?? 0) } };
    } catch (e) {
      this.event(g, "error", `could not read grid #${g.id} again: ${msg(e)}`);
    }
    try {
      await g.engine.resume();
    } finally {
      this.resumed(g);
      this.sync();
      this.o.hub.changed();
    }
  }

  /**
   * Close position on a market whose grid is a failed resume: its engine (with no grid) cancels the market's
   * orders and closes the whole position. Once that is done the row is stored stopped and the market freed.
   */
  private async closeFailed(g: Grid, symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }> {
    let r: CloseResult | { status: 400 | 409; error: string } = await g.engine.closePosition(symbol);
    if ("status" in r && r.status === 400) {
      // no position: its orders still rest (the engine cancels only before a close)
      try {
        await g.chain!.cancelAll(symbol);
        r = { nothing: "no position to close; the grid's orders were cancelled" };
      } catch (e) {
        return { status: 409, error: `could not cancel the grid's orders: ${msg(e)}` };
      }
    }
    if ("status" in r || "error" in r) return r;
    const stored = g.stored!;
    try {
      // its state may be what its engine could not read: only the row's own fields are written
      await this.o.store.saveGrid(g.id!, { ...stored.state, status: "stopped", stoppedBy: "user", resting: {}, fills: [], appliedSeqs: [] }, stored.sync);
    } catch (e) {
      this.event(g, "error", `the position was closed, but grid #${g.id} could not be stored as stopped: ${msg(e)}`);
      return r;
    }
    this.event(g, "stop", `grid #${g.id} (it could not be loaded) stopped: its orders cancelled and its position closed`);
    g.feed?.close();
    this.grids = this.grids.filter((x) => x !== g);
    this.sync();
    this.o.hub.changed();
    return r;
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

  /** Its resume is waiting or in flight, or (a Start's grid) its engine holds no state yet. */
  private starting(g: Grid): boolean {
    return g.waiting !== null || g.resuming || (!g.failed && g.engine.current() === null);
  }

  async stop(id: number, opts: { close?: boolean }): Promise<{ ok: true; closed?: CloseResult } | { error: string; status: 404 | 409 }> {
    const g = this.grids.find((x) => x.id === id);
    if (!g) return { error: `no live grid ${id}`, status: 404 };
    // nothing is reported done for a grid whose engine holds no state: try again once it has
    if (this.starting(g)) return { error: STILL_STARTING, status: 409 };
    if (g.failed) {
      await this.retryResume(g);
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
    if (g && this.starting(g)) return Promise.resolve({ status: 409, error: STILL_STARTING });
    if (g?.failed) return this.closeFailed(g, symbol);
    if (g) return g.engine.closePosition(symbol);
    // one at a time with Starts, so a Start on this market never runs beside it
    return this.serial(() => (here() ?? this.create(symbol, null)).engine.closePosition(symbol));
  }

  /**
   * Every live or halted grid, oldest first. One grid's view that cannot be computed is listed with no P&L
   * and no margin (its error stored once as its event); the others are not affected.
   */
  live(): GridView[] {
    return this.grids.flatMap((g): GridView[] => {
      const grid = this.stateOf(g);
      if (g.id === null || !grid || !OCCUPYING.includes(grid.status)) return [];
      try {
        const s = g.engine.state();
        const budget = grid.config.marginBudgetUsd;
        const margin = !g.failed && budget !== undefined && budget > 0 && s.markTicks !== null ? gridMargin(grid, s.markTicks, budget) : null;
        g.viewError = null;
        return [{ id: g.id, state: grid, pnl: g.failed ? null : s.pnl, margin, view: s.view, log: s.fills, resumeFailed: g.failed, ...this.note(g) }];
      } catch (e) {
        if (g.viewError !== msg(e)) this.event(g, "error", `could not compute the grid's P&L or margin: ${msg(e)}`);
        g.viewError = msg(e);
        return [{ id: g.id, state: grid, pnl: null, margin: null, view: EMPTY_VIEW, log: [], resumeFailed: g.failed, ...this.note(g) }];
      }
    }).sort((a, b) => a.id - b.id);
  }

  /** The grid's `note` for the page: its resume first (waiting or in flight, then failed), then a view that threw. */
  private note(g: Grid): { note?: GridNote } {
    if (g.waiting !== null || g.resuming) return { note: "resuming" };
    if (g.failed) return { note: "resume-failed" };
    if (g.viewError !== null) return { note: "view-error" };
    return {};
  }

  private feedOf(symbol: string): MarketFeed | null {
    return this.grids.find((g) => g.symbol === symbol && g.feed)?.feed ?? null;
  }

  routeFill(symbol: string, f: StreamFill): void {
    this.feedOf(symbol)?.onFill(f);
  }

  routeTrades(symbol: string, t: MarketTrade[]): void {
    this.feedOf(symbol)?.onTrades(t);
  }

  /** A transaction touched several followed orderbooks: none of its fills were applied; each market's check finds them. */
  ambiguous(symbols: string[]): void {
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
