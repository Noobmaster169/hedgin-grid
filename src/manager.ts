import type { AccountReader } from "./account.js";
import type { Alerts } from "./alerts.js";
import { type CloseResult, Engine, type EngineDeps, type EngineView, type LogKind } from "./engine.js";
import { MarketFeed, type SetTimer } from "./feed.js";
import type { GridConfig, GridPnl, GridState } from "./grid.js";
import type { LiveHub } from "./live.js";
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
}

const OCCUPYING: readonly (GridState["status"] | undefined)[] = ["starting", "running", "halted"];
const FOLLOWED: readonly (GridState["status"] | undefined)[] = ["starting", "running"];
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

  constructor(
    private readonly o: {
      store: Store;
      accountId: number;
      markets(): PerpMarket[];
      maxGrids: number;
      /** `market()`: the market as the current list has it, else as the grid was created with; throws only when neither knows it. */
      engineDeps(symbol: string, gridId: () => number, market: () => PerpMarket): ChainDeps;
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

  private status(g: Grid) {
    return g.engine.state().grid?.status;
  }

  private create(symbol: string, stored: StoredGrid | null): Grid {
    const m = this.o.markets().find((x) => x.symbol === symbol);
    const g: Grid = { id: stored?.id ?? null, symbol, market: m ?? null, engine: null as unknown as Engine, feed: null, stored, liveExists: false, ending: false };
    g.engine = new Engine(this.deps(g));
    return g;
  }

  private deps(g: Grid): EngineDeps {
    const { store, accountId, account, hub } = this.o;
    const mine = (s: string) => {
      if (s !== g.symbol) throw new Error(`the ${g.symbol} grid asked about ${s}`);
    };
    return {
      ...this.o.engineDeps(g.symbol, () => g.id ?? 0, () => this.marketOf(g)),
      save: async (s, sync) => {
        if (g.id !== null) return store.saveGrid(g.id, s, sync);
        try {
          g.id = await store.createGrid(accountId, s, sync);
        } catch (e) {
          if (e instanceof LiveGridExists) g.liveExists = true;
          throw e;
        }
      },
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
  private event(g: Grid, kind: string, message: string, t = Date.now()) {
    this.print(`${new Date(t).toISOString()} [${kind}] ${g.symbol} #${g.id ?? "-"}: ${message}`);
    const id = g.id;
    if (id !== null) this.o.writes.push("a log line", () => this.o.store.addEvent(id, kind, message, t));
  }

  private raise(kind: Parameters<Alerts["raise"]>[0], message: string, g: Grid) {
    void this.o.alerts.raise(kind, message, Date.now(), g.id ?? undefined).then(() => this.o.hub.changed());
  }

  /** A starting or running grid's claim on the collateral; 0 for the others. */
  private share(g: Grid): number {
    const s = g.engine.state().grid;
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
      const want = this.grids.filter((g) => g.id !== null && FOLLOWED.includes(this.status(g)));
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
    const rows = await this.closeExtras(await this.o.store.loadGrids(this.o.accountId, ["starting", "running", "halted"]));
    this.resuming = true;
    try {
      const gs = rows.map((r) => this.create(r.state.config.symbol, r));
      this.grids.push(...gs);
      // each resume never rejects; their checks share the account read
      await Promise.all(gs.map((g) => g.engine.resume()));
    } finally {
      this.resuming = false;
    }
    this.sync();
  }

  /**
   * One grid per market: of several rows stored for one market, the starting or running one (else the newest)
   * is kept; each other is stored as stopped without touching the market, so the kept grid's orders stay.
   */
  private async closeExtras(rows: StoredGrid[]): Promise<StoredGrid[]> {
    const keep = new Map<string, StoredGrid>();
    const rank = (r: StoredGrid) => [FOLLOWED.includes(r.state.status) ? 1 : 0, r.id];
    for (const r of rows) {
      const k = keep.get(r.state.config.symbol);
      const [a, b] = [rank(r), k && rank(k)];
      if (!b || a[0]! > b[0]! || (a[0] === b[0] && a[1]! > b[1]!)) keep.set(r.state.config.symbol, r);
    }
    for (const r of rows) {
      const k = keep.get(r.state.config.symbol)!;
      if (k === r) continue;
      const g: Grid = { id: r.id, symbol: k.state.config.symbol, market: null, engine: null as unknown as Engine, feed: null, stored: r, liveExists: false, ending: true };
      const text = `two grids were stored for ${g.symbol}: #${r.id} was closed without touching the market; #${k.id} continues`;
      try {
        await this.o.store.saveGrid(r.id, { ...r.state, status: "stopped", stoppedBy: "user" }, r.sync);
        this.event(g, "stop", text);
        this.raise("duplicate-grid", text, g);
      } catch (e) {
        this.event(g, "error", `could not close #${r.id}, a second grid stored for ${g.symbol} (left out; tried again at the next start): ${msg(e)}`);
      }
    }
    return rows.filter((r) => keep.get(r.state.config.symbol) === r);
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
    return g.liveExists ? this.clearOrphan(sym) : r;
  }

  /**
   * The market has a live row no engine here owns: a Start whose create committed but whose reply was lost.
   * It is halted (its orders cancelled) through an engine of its own, then stopped so the market is free.
   */
  private async clearOrphan(sym: string): Promise<{ error: string }> {
    const running = { error: `a grid is already running on ${sym}; stop it first` };
    const [row] = (await this.o.store.loadGrids(this.o.accountId, ["starting", "running"])).filter((r) => r.state.config.symbol === sym);
    if (!row || row.state.status !== "starting" || this.grids.some((g) => g.id === row.id)) return running;
    const g = this.create(sym, row);
    await g.engine.resume();
    if (g.engine.state().grid?.status === "halted") await g.engine.stop().catch((e) => this.print(`${new Date().toISOString()} [error] ${sym} #${row.id}: could not stop the unfinished start: ${msg(e)}`));
    if (g.engine.state().grid?.status !== "stopped") {
      // kept as a halted grid: it holds its market until its Stop clears it
      this.grids.push(g);
      this.sync();
      return { error: `a previous start on ${sym} did not finish and could not be cancelled yet; clear the halted ${sym} grid` };
    }
    return { error: `a previous start on ${sym} did not finish and was cancelled; press Start again` };
  }

  async stop(id: number, opts: { close?: boolean }): Promise<{ ok: true; closed?: CloseResult } | { error: string; status: 404 }> {
    const g = this.grids.find((x) => x.id === id);
    if (!g) return { error: `no live grid ${id}`, status: 404 };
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
    if (g) return g.engine.closePosition(symbol);
    // one at a time with Starts, so a Start on this market never runs beside it
    return this.serial(() => (here() ?? this.create(symbol, null)).engine.closePosition(symbol));
  }

  /** Every live or halted grid, oldest first. */
  live(): GridView[] {
    return this.grids.flatMap((g) => {
      const s = g.engine.state();
      if (g.id === null || !s.grid || !OCCUPYING.includes(s.grid.status)) return [];
      const budget = s.grid.config.marginBudgetUsd;
      const margin = budget !== undefined && budget > 0 && s.markTicks !== null ? gridMargin(s.grid, s.markTicks, budget) : null;
      return [{ id: g.id, state: s.grid, pnl: s.pnl, margin, view: s.view, log: s.fills }];
    }).sort((a, b) => a.id - b.id);
  }

  /** The engine state of the live or halted grid with the lowest id (what the single-grid API shows), or null. */
  shown(): (ReturnType<Engine["state"]> & { id: number }) | null {
    const v = this.live()[0];
    const g = v && this.grids.find((x) => x.id === v.id);
    return g ? { ...g.engine.state(), id: v.id } : null;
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
