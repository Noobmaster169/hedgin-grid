import type { AccountReader } from "./account.js";
import { type Alerts, intervalText } from "./alerts.js";
import type { Engine, EngineDeps, EngineView, LogKind } from "./engine.js";
import type { MarketFeed, SetTimer } from "./feed.js";
import type { GridPnl, GridState } from "./grid.js";
import { type GridMargin, type guard, gridMargin } from "./margin.js";
import type { LiveHub } from "./live.js";
import type { PerpMarket } from "./phoenix/types.js";
import { type FundingRow, LiveGridExists, type Store, type StoredGrid } from "./store/store.js";
import type { WriteQueue } from "./store/writeQueue.js";
import type { FillStream } from "./stream.js";

/**
 * `note`, for the page: `resuming` while its resume waits or runs (Stop answers "still starting up"),
 * `resume-failed` once its resume failed, `view-error` when its P&L or margin could not be computed (it runs on).
 * Absent otherwise.
 */
export type GridNote = "resuming" | "resume-failed" | "view-error";
/**
 * A live or halted grid as the API shows it. `log`: its engine's log lines, oldest first. `resumeFailed`: its
 * resume finished with no state (an unreadable row, a store that did not answer): listed with its stored
 * state, unmanaged, until its Stop resumes it or Close position closes it.
 */
/** `markTicks`: the price its P&L is marked at (null before one, or for a failed resume). `marginLowHalt`: see `Grid`. */
export interface GridView { id: number; state: GridState; pnl: GridPnl | null; margin: GridMargin | null; view: EngineView; log: { t: number; kind: LogKind; msg: string }[]; resumeFailed: boolean; markTicks: number | null; note?: GridNote; marginLowHalt?: true }
/** What `main` builds for one market: everything of `EngineDeps` that reaches the chain. The manager adds the rest. */
export type ChainDeps = Omit<EngineDeps, "save" | "load" | "readPosition" | "allocated" | "funds" | "requestCheck" | "log" | "alert" | "missedFills" | "changed" | "funding">;

/** One grid the manager runs: its engine for its whole life, and its feed while it starts or runs. */
export interface Grid {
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
  /** Its Close position (as a failed resume) is in flight: Stop and another Close answer "still starting up". */
  closing: boolean;
  /**
   * Its resume finished and its engine holds no state: listed with its stored state, no feed, its market
   * held. Stop retries the resume; Close position closes the market through the engine and stops the row.
   */
  failed: boolean;
  /** Its chain deps (Close position on a failed resume cancels through them). */
  chain: ChainDeps | null;
  /**
   * When the stream last skipped a transaction that touched this grid's market and another (by the grid's own
   * clock); null when none. Fills a book check finds after it are expected, not a decoding gap.
   */
  ambiguousAt: number | null;
  /** The last error computing its view for the API (logged once until it changes). */
  viewError: string | null;
  /** The last error building its entry of the state push (logged once until it changes). */
  pushError: string | null;
  /** Halted: whether it halted on an empty book while the account's margin was low (null until looked at; see `AccountWatch.noteHalt`). */
  marginLowHalt: boolean | null;
}

export const OCCUPYING: readonly (GridState["status"] | undefined)[] = ["starting", "running", "halted"];
export const FOLLOWED: readonly (GridState["status"] | undefined)[] = ["starting", "running"];
const EMPTY_VIEW: EngineView = { midTicks: null, positionLots: null, collateralUsd: null, at: null };
export const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A halted grid this process holds the state of: its market stays on the stream so it follows the price. */
export function haltedPriced(g: Grid): boolean {
  return g.id !== null && !g.waiting && !g.failed && !g.ending && g.engine.current()?.status === "halted";
}

/**
 * A halted grid with a stop price that can close (a book, order or startup halt): it keeps a feed, so its periodic
 * check reads the book's mid and its stop prices apply while the stream is down (`Engine.check`), as a running
 * grid's do. A position halt's stop only posts a note: it keeps none.
 */
export function haltedWithStops(g: Grid): boolean {
  const s = haltedPriced(g) ? g.engine.current() : null;
  if (!s || (s.haltKind !== "book" && s.haltKind !== "order" && s.haltKind !== "startup")) return false;
  return s.config.stopBelow !== undefined || s.config.stopAbove !== undefined;
}

export const STILL_STARTING = "the grid is still starting up; try again in a moment";

/** Its resume is waiting or in flight, its Close position as a failed resume is, or (a Start's grid) its engine holds no state yet. */
export function starting(g: Grid): boolean {
  return g.waiting !== null || g.resuming || g.closing || (!g.failed && g.engine.current() === null);
}

/** The grid's state: its engine's, or the stored one while its resume waits (or failed). */
export function stateOf(g: Grid): GridState | null {
  return g.engine.current() ?? (g.waiting || g.failed ? (g.stored?.state ?? null) : null);
}

/** The grid's `note` for the page: its resume first (waiting or in flight, then failed), then a view that threw. */
function note(g: Grid): { note?: GridNote } {
  if (g.waiting !== null || g.resuming) return { note: "resuming" };
  if (g.failed) return { note: "resume-failed" };
  if (g.viewError !== null) return { note: "view-error" };
  return {};
}

/**
 * A live or halted grid's view, or null for any other. One that cannot be computed is listed with no P&L and
 * no margin (its error passed to `logError` once until it changes).
 */
export function gridView(g: Grid, logError: (message: string) => void): GridView | null {
  const grid = stateOf(g);
  if (g.id === null || !grid || !OCCUPYING.includes(grid.status)) return null;
  try {
    const s = g.engine.state();
    const budget = grid.config.marginBudgetUsd;
    const margin = !g.failed && budget !== undefined && budget > 0 && s.markTicks !== null ? gridMargin(grid, s.markTicks, budget) : null;
    g.viewError = null;
    return { id: g.id, state: grid, pnl: g.failed ? null : s.pnl, margin, view: s.view, log: s.fills, resumeFailed: g.failed, markTicks: g.failed ? null : s.markTicks, ...note(g), ...(g.marginLowHalt ? { marginLowHalt: true as const } : {}) };
  } catch (e) {
    if (g.viewError !== msg(e)) logError(`could not compute the grid's P&L or margin: ${msg(e)}`);
    g.viewError = msg(e);
    return { id: g.id, state: grid, pnl: null, margin: null, view: EMPTY_VIEW, log: [], resumeFailed: g.failed, markTicks: null, ...note(g), ...(g.marginLowHalt ? { marginLowHalt: true as const } : {}) };
  }
}

/** What the manager lends one grid's engine deps: the account's shared parts and the grid's own paths. */
export interface DepsHost {
  store: Pick<Store, "saveGrid" | "createGrid">;
  accountId: number;
  /** How often each market's book check runs (ms). */
  bookCheckMs: number;
  account: Pick<AccountReader, "read">;
  hub: Pick<LiveHub, "live" | "changed">;
  /** The grid's chain deps, from `main`: `gridId()` its row id, `market()` its market as the manager resolves it. */
  chain(gridId: () => number | null, market: () => PerpMarket): ChainDeps;
  marketOf(): PerpMarket;
  /** For a Start: the account's funds as `EngineDeps.funds` gives them. */
  funds: NonNullable<EngineDeps["funds"]>;
  /** The grid's funding since its start, from the stored rows (`AccountWatch.fundingSince`); absent: funding is not read. */
  funding?(symbol: string, sinceMs: number): Promise<number | null>;
  event(kind: string, message: string, t?: number): void;
  raise(kind: Parameters<Alerts["raise"]>[0], message: string): void;
  sync(): void;
}

/** The engine deps of one grid: its chain deps (kept as `g.chain`) and what the manager adds to them. */
export function gridDeps(h: DepsHost, g: Grid): EngineDeps {
  const { store, accountId, account, hub } = h;
  const mine = (s: string) => {
    if (s !== g.symbol) throw new Error(`the ${g.symbol} grid asked about ${s}`);
  };
  const chain = h.chain(() => g.id, () => h.marketOf());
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
      const { assetId } = h.marketOf();
      const a = await account.read(minSlot);
      return { positionLots: a.positions.get(assetId)?.lots ?? 0, collateralUsd: a.collateralUsd, slot: a.slot };
    },
    // a grid's Start is checked against what the other grids and the positions outside them hold
    funds: (s, markUsd) => (mine(s), h.funds(s, markUsd)),
    ...(h.funding ? { funding: h.funding } : {}),
    requestCheck: () => g.feed?.checkSoon(),
    log: (l) => h.event(l.kind, l.msg, l.t),
    alert: (kind, message) => h.raise(kind, message),
    // missed during an outage is expected, and so after a transaction the stream skipped on this market (one
    // touching several orderbooks is left to the book check); missed otherwise while it was live means it can't
    // read some fills
    missedFills: (n, since) => {
      const live = hub.live();
      if (live.stream !== "live" || live.streamSince > since) return;
      if (g.ambiguousAt !== null && g.ambiguousAt >= since) {
        h.event("check", `book check: ${n} fill${n > 1 ? "s" : ""} came in a transaction that touched more than one market; the stream leaves those to the book check`);
        return;
      }
      h.raise("missed-while-live", `The book check found ${n} fill${n > 1 ? "s" : ""} on ${g.symbol} the fill stream did not report, although it was live the whole time. Phoenix may have a fill format the bot can't read yet; the grid stays correct through book checks (up to ${intervalText(Math.round(h.bookCheckMs / 1000))} late).`);
    },
    changed: () => {
      hub.changed();
      h.sync();
    },
  };
}

/** What `main` (and the tests) give the manager. */
export interface ManagerOptions {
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
  /** The account's funding events at or after `sinceMs`, from Phoenix's funding history; absent: funding is not read. */
  fetchFunding?(sinceMs: number): Promise<FundingRow[]>;
  /** Phoenix's mark price of every market (USD by symbol), for positions outside the grids; absent: those are never priced. */
  fetchMarks?(): Promise<Map<string, number>>;
  /** The account guard (`margin.ts`'s by default; a test may replace it). */
  guard?: typeof guard;
  /** The clock of the account watch: funding reads, snapshots, the guard's alerts (Date.now by default). */
  now?(): number;
}
