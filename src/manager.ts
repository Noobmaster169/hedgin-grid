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
export interface GridView { id: number; state: GridState; pnl: GridPnl | null; margin: GridMargin | null; view: EngineView; log: { t: number; kind: LogKind; msg: string }[] }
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
}

const OCCUPYING: readonly (GridState["status"] | undefined)[] = ["starting", "running", "halted"];
const FOLLOWED: readonly (GridState["status"] | undefined)[] = ["starting", "running"];
/** How long a grid with a transaction still unknown at startup waits before its first check. */
const UNKNOWN_TX_WAIT_MS = 2_000;
const STILL_STARTING = "the grid is still starting up; try again in a moment";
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
    return g.engine.state().grid ?? (g.waiting ? (g.stored?.state ?? null) : null);
  }

  private status(g: Grid) {
    return this.stateOf(g)?.status;
  }

  private create(symbol: string, stored: StoredGrid | null): Grid {
    const m = this.o.markets().find((x) => x.symbol === symbol);
    const g: Grid = { id: stored?.id ?? null, symbol, market: m ?? null, engine: null as unknown as Engine, feed: null, stored, liveExists: false, ending: false, waiting: null };
    g.engine = new Engine(this.deps(g));
    return g;
  }

  private deps(g: Grid): EngineDeps {
    const { store, accountId, account, hub } = this.o;
    const mine = (s: string) => {
      if (s !== g.symbol) throw new Error(`the ${g.symbol} grid asked about ${s}`);
    };
    return {
      ...this.o.engineDeps(g.symbol, () => g.id, () => this.marketOf(g)),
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
      const want = this.grids.filter((g) => g.id !== null && !g.waiting && FOLLOWED.includes(this.status(g)));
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
    this.resuming = true;
    try {
      // each resume never rejects; their checks share the account read
      await Promise.all(gs.filter((g) => !late.includes(g)).map((g) => g.engine.resume()));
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
        g.waiting = null;
        this.sync();
        this.o.hub.changed();
      });
    return begin;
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
    if (!g.engine.state().grid) this.grids = this.grids.filter((x) => x !== g);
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

  /**
   * Waits for a grid's engine to hold its state (a delayed resume, then what its engine has queued); false
   * when it still holds none (its resume failed): nothing may then report a Stop or a close as done.
   */
  private async ready(g: Grid): Promise<boolean> {
    await g.waiting;
    if (!g.engine.state().grid) await g.engine.idle();
    return g.engine.state().grid !== null;
  }

  async stop(id: number, opts: { close?: boolean }): Promise<{ ok: true; closed?: CloseResult } | { error: string; status: 404 | 409 }> {
    const g = this.grids.find((x) => x.id === id);
    if (!g) return { error: `no live grid ${id}`, status: 404 };
    // a grid still waiting to resume is stopped once it has resumed (its engine holds no state before)
    if (!(await this.ready(g))) return { error: STILL_STARTING, status: 409 };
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
    if (g) return this.ready(g).then((ok) => (ok ? g.engine.closePosition(symbol) : { status: 409 as const, error: STILL_STARTING }));
    // one at a time with Starts, so a Start on this market never runs beside it
    return this.serial(() => (here() ?? this.create(symbol, null)).engine.closePosition(symbol));
  }

  /** Every live or halted grid, oldest first. */
  live(): GridView[] {
    return this.grids.flatMap((g) => {
      const s = g.engine.state();
      const grid = this.stateOf(g);
      if (g.id === null || !grid || !OCCUPYING.includes(grid.status)) return [];
      const budget = grid.config.marginBudgetUsd;
      const margin = budget !== undefined && budget > 0 && s.markTicks !== null ? gridMargin(grid, s.markTicks, budget) : null;
      return [{ id: g.id, state: grid, pnl: s.pnl, margin, view: s.view, log: s.fills }];
    }).sort((a, b) => a.id - b.id);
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
