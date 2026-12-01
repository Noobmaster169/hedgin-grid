import { NOT_EXPECTED, closePlan } from "./closePlan.js";
import type { PerpMarket } from "./phoenix/types.js";
import { type Action, type Side, type Fill, type FillRecord, type GridConfig, type GridState, type OurOrder, type PlaceAction, applyFill, buildGrid, expectedPosition, openingOrder, withOpening, gridPnl, haltedPosition, initialActions, missedFills, notionalUsd, partialsFound, reconcile, stopTrigger, usdPerTick, withFill, withPnlFields } from "./grid.js";
import { CANCEL_FAILED_TAIL } from "./alerts.js";
import { startCheck } from "./margin.js";
import { type SyncMarks, fillKey } from "./store/store.js";

/**
 * A long or short grid's opening whose outcome is not known (sent unconfirmed, or a restart during Start): booked
 * at the price of the level the grid rests at, with the taker fee, and no fill record. `unbookPendingOpening`
 * takes it back exactly when a close shows it never landed.
 */
export function bookPendingOpening(g: GridState): GridState {
  return withOpening(g, g.levelTicks[g.e]!, g.market.takerFee);
}

/** A startup halt holding an opening with no recorded fill and no halt position (`bookPendingOpening`'s grids). */
export function hasPendingOpening(g: GridState): boolean {
  return g.haltKind === "startup" && (g.haltPositionLots ?? null) === null && openingOrder(g) !== null && !g.fills.some((f) => f.via === "open");
}

/** The grid without its pending opening: flat at its base, its booking reversed. */
export function unbookPendingOpening(g: GridState): GridState {
  const o = openingOrder(g)!;
  const n = notionalUsd(g.market, g.levelTicks[g.e]!, o.lots);
  return { ...g, e: g.e0, cashUsd: g.cashUsd + (o.side === "buy" ? n : -n), feesUsd: g.feesUsd - n * (g.market.takerFee ?? 0) };
}

/** Everything the engine does to the outside world; main.ts wires the real ones. */
export interface EngineDeps {
  now(): number;
  market(symbol: string): Promise<PerpMarket>;
  mark(symbol: string): Promise<number>;
  /**
   * Places every order of `actions` in ONE transaction (all land or none); `slot` = the slot it confirmed
   * in. `fast`: send at once, without simulating first (a fill's counter order).
   * On a failure, `landed: "no"` only when the transaction certainly did not land (it failed simulation or
   * failed on chain); absent when it may still have (expired or unreadable).
   */
  place(actions: PlaceAction[], opts?: { fast?: boolean }): Promise<{ ok: true; signature: string; slot: number } | { ok: false; error: string; landed?: "no" }>;
  /** How many orders fit in one transaction (compute is the limit: about 300k units an order). Default 4. */
  placePerTx?: number;
  /** Our trader's book id from one of our confirmed placements; null when it can't be found. */
  resolveTraderId(symbol: string, signature: string): Promise<number | null>;
  /** Cancels every order on the market; resolves with the slot the cancel confirmed in. */
  cancelAll(symbol: string): Promise<number>;
  /** One reduce-only, fill-or-kill market order (capped 50 bps through the top of book). */
  /** `mayLand`: sent, but its status could not be read; it may still land. */
  closeMarket(symbol: string, side: Side, lots: number): Promise<{ ok: true; signature: string; slot: number } | { ok: false; error: string; mayLand?: boolean }>;
  /**
   * A long or short grid's opening order: not reduce-only, whole or nothing, at most `openMaxTicks` past the best
   * price (`limitTicks`, when the book was read). `mayLand`: sent, but its status could not be read.
   */
  openMarket(symbol: string, side: Side, lots: number): Promise<{ ok: true; signature: string; slot: number; limitTicks: number } | { ok: false; error: string; mayLand?: boolean; limitTicks?: number }>;
  /** The opening order's tick allowance, for messages. Default 3. */
  openMaxTicks?: number;
  /** Our taker fill in a confirmed transaction (`quoteUsd` = its total value, `feeUsd` = its fee); null when it has none. */
  takerFill(symbol: string, signature: string): Promise<{ side: Side; lots: number; quoteUsd: number; feeUsd?: number } | null>;
  /** Funding paid (−) or received (+) on the market since `sinceMs`; null when it can't be read. */
  funding?(symbol: string, sinceMs: number): Promise<number | null>;
  /**
   * Our orders, read from a node at `minSlot` or later; `slot` is the slot it was read at. `top`: the best bid and
   * ask (null when a side is empty; absent: not known), which a halted grid's check needs before it uses the mid.
   */
  readBook(symbol: string, traderId: number, minSlot: number): Promise<{ orders: OurOrder[]; midTicks: number | null; top?: { bidTicks: number; askTicks: number } | null; slot: number }>;
  /** The settled position, read at `minSlot` or later, and the slot it was read at. */
  readPosition(symbol: string, minSlot: number): Promise<{ positionLots: number; collateralUsd: number; slot: number }>;
  /** What the other grids' budgets hold now (USD; halted grids' included), so a new grid's budget must fit the rest of the equity. Default 0. */
  allocated?(): number;
  /** The account's equity on Phoenix (USD), what `allocated` is taken from; absent or null: the collateral read at Start. */
  equity?(): number | null;
  /**
   * For a Start on `symbol` at `markUsd` (a position already held there is valued at it): the account's equity, what
   * the other grids' budgets and the positions on markets with no grid hold of it (`outsideMarginUsd` of that), and
   * the symbols of outside positions that cannot be priced now (Start is then refused: free is not known). Absent:
   * `equity` and `allocated` are used, with no outside position.
   */
  funds?(symbol: string, markUsd: number): Promise<{ equityUsd: number | null; allocatedUsd: number; outsideMarginUsd: number; unpriced: string[] }>;
  /** Asks for a book check soon (main runs one about 2 s later; repeated asks collapse into one). */
  requestCheck(): void;
  /** Something the operator must see: shown in red on the page until dismissed. */
  alert?(kind: "close-failed" | "close-unconfirmed" | "stop-triggered", message: string): void;
  /** A book check found `n` fills the stream had not reported since the last look at `sinceMs`. */
  missedFills?(n: number, sinceMs: number): void;
  /** Anything the page shows changed: the grid, the log or the view. */
  changed?(): void;
  /**
   * Commits the grid and the engine's sync marks. The engine sends nothing that depends on a change before
   * its save resolved, and never runs two saves at once (each starts after the previous one settled).
   */
  save(s: GridState, sync: SyncMarks): Promise<void>;
  load(): Promise<{ state: GridState; sync: SyncMarks } | null>;
  log(line: { t: number; kind: LogKind; msg: string }): void;
  sleep(ms: number): Promise<void>;
}

/** What the last book check (or a fill's event) showed of the market and the account. */
export interface EngineView { midTicks: number | null; positionLots: number | null; collateralUsd: number | null; at: number | null }
export type LogKind = "start" | "fill" | "check" | "halt" | "stop" | "close" | "error";
/** `positionAfterLots`: our position in the market once this fill settled, when the event carries it. */
export type EngineFill = Fill & { slot: number; positionAfterLots?: number };
export type CloseResult = { lots: number; side: Side; signature: string } | { nothing: string } | { error: string; mayLand?: boolean };
const KEEP_LOG = 200;
const KEEP_FILLS = 500;
const RECHECK_MS = 2_000;
const PLACE_PER_TX = 4;
/** Further attempts at the market close after a stop price, when the first one fails. */
const STOP_CLOSE_RETRIES = 3;
/** After a stop-price attempt failed, trades beyond the stop are ignored this long before it is tried again. */
const STOP_RETRY_MS = 30_000;
/** After a halted grid's close was sent but not confirmed: by then it has landed or can no longer land. */
const UNCONFIRMED_CLOSE_WAIT_MS = 150_000;
/** A halted grid's check uses the book's mid for its stop prices only when the spread is at most this share of it. */
const HALTED_MAX_SPREAD = 0.01;
/** Further attempts at a halt's cancel-all when the first one fails, 2 s apart. */
const HALT_CANCEL_RETRIES = 3;
/** Why a running grid halts on an empty book after a Stop that cancelled its orders but could not be stored. */
export const STOP_UNSAVED_REASON = "a Stop cancelled this grid's orders but could not be saved (the database was unavailable); press Stop again";
/** Transactions of one batch of placements sent at the same time. */
const PLACE_CONCURRENCY = 4;
type PlaceResult = Awaited<ReturnType<EngineDeps["place"]>>;

/**
 * Owns the one grid. Every public method runs on a single queue, so a fill from the stream and a book
 * check never interleave. State is saved after every change.
 *
 * A fill's counter order is the one thing that does not hold the queue: it is sent and the next fill is
 * handled at once, while the send confirms in the background (`pending`). Everything that reads or
 * changes the book (a check, a stop, a close, a start) first waits for those sends to settle, so a
 * check can never re-place an order that is still on its way.
 */
export class Engine {
  private grid: GridState | null = null;
  private lines: { t: number; kind: LogKind; msg: string }[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  /** The last save requested: the next one starts once it settled, so two saves never overlap. */
  private saving: Promise<void> = Promise.resolve();
  /** Slot of the last settled position read: fills at or before it are already in that position. */
  private checkedSlot = 0;
  /** Slot of our last confirmed place or cancel: a book read older than it can't show that order. */
  private txSlot = 0;
  /** Slot of the last stream fill applied: a book read older than it would undo that fill. */
  private fillSlot = 0;
  /** When the grid's state was last known to match the chain: its start, or the last book check. */
  private lastLookAt = 0;
  private view: EngineView = { midTicks: null, positionLots: null, collateralUsd: null, at: null };
  /** The last trade on the grid's market, in ticks: the price P&L is marked at between book checks. */
  private lastTicks: number | null = null;
  /** Counter-order sends still confirming. */
  private pending = new Set<Promise<void>>();
  /** A stop price was reached and its stop is queued or running. */
  private stopping = false;
  /** A stop-price attempt failed: no new one starts before this time (ms). */
  private stopRetryAt = 0;
  /**
   * A stop price was reached and its stop failed: owed until a stop succeeds or a new grid starts. Once
   * `stopRetryAt` passed, a book check tries it again instead of reconciling (the stream may be down).
   */
  private stopOwed: "stop-below" | "stop-above" | null = null;
  /** What a book check found, reported (alert, log line) only once the check's save is committed. */
  private unreported: (() => void)[] = [];
  /** A Stop cancelled the orders but its save failed: the grid runs on in memory with none on the book. */
  private stopUnsaved = false;
  /** Stop sides already reported for a halted grid that will not be closed for you (its halt kind). */
  private haltedStopNoted = new Set<string>();

  constructor(private readonly deps: EngineDeps) {}

  /** `markTicks`: the price the P&L is marked at (the last trade, else the last book mid); null before either. */
  /** The grid as it stands, with nothing computed (never throws). */
  current(): GridState | null {
    return this.grid;
  }

  state() {
    const markTicks = this.lastTicks ?? this.view.midTicks;
    return { grid: this.grid, fills: [...this.lines], view: { ...this.view }, pnl: this.grid ? gridPnl(this.grid, markTicks) : null, sync: this.marks(), markTicks };
  }

  /** Resolves once everything queued so far (a stop and its close included) has finished. */
  idle(): Promise<void> {
    return this.run(async () => undefined);
  }

  /** Waits for every counter order still being sent. */
  private async settle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private marks(): SyncMarks {
    return { checkedSlot: this.checkedSlot, txSlot: this.txSlot, fillSlot: this.fillSlot, lastLookAt: this.lastLookAt };
  }

  private setMarks(m: SyncMarks) {
    ({ checkedSlot: this.checkedSlot, txSlot: this.txSlot, fillSlot: this.fillSlot, lastLookAt: this.lastLookAt } = m);
  }

  /** Adds fill records, each with a `seq` no other record of the grid has. */
  private addFills(records: FillRecord[]) {
    if (!this.grid || !records.length) return;
    const fills = this.grid.fills ?? [];
    const taken = new Set(fills.map((f) => f.seq));
    const added = records.map((r) => {
      let seq = r.seq!;
      for (let i = 2; taken.has(seq); i++) seq = `${r.seq}#${i}`;
      taken.add(seq);
      return { ...r, seq };
    });
    this.grid = { ...this.grid, fills: [...fills, ...added].slice(-KEEP_FILLS) };
  }

  /**
   * Records a close's fill on the grid of that market and books its quote and fee (only up to the grid's
   * own inventory: lots beyond it belonged to a position the grid never held). A failed read is logged,
   * never fatal: the P&L then lacks this close.
   */
  private async recordClose(symbol: string, signature: string) {
    try {
      const f = await this.deps.takerFill(symbol, signature);
      const g = this.grid;
      if (!g || g.config.symbol !== symbol) return;
      if (!f || f.lots <= 0) {
        this.log("close", "the close's fill could not be read: the grid's P&L does not include this close");
        return;
      }
      const avgTicks = f.quoteUsd / (f.lots / 10 ** g.market.baseLotsDecimals) / usdPerTick(g.market);
      const inventory = gridPnl(g, null).positionLots;
      // only a close that reduces the grid's own inventory is the grid's: a whole-position close can run the other way
      const reduces = inventory !== 0 && (inventory > 0 ? "sell" : "buy") === f.side;
      const own = reduces ? Math.min(f.lots, Math.abs(inventory)) : 0;
      if (own > 0) {
        const fee = f.feeUsd !== undefined ? { usd: (f.feeUsd * own) / f.lots } : { rate: g.market.takerFee };
        // `closed` (nothing left to float) only when the close took the whole inventory
        this.grid = { ...withFill(g, f.side, avgTicks, own, fee), closed: own === Math.abs(inventory) };
      }
      this.addFills([{ t: this.deps.now(), side: f.side, priceTicks: Math.round(avgTicks * 1e6) / 1e6, lots: f.lots, counter: null, via: "close", sig: signature, seq: `close:${signature}` }]);
      await this.save();
    } catch (e) {
      this.log("error", `could not read or save the close's fill: ${msg(e)}`);
    }
  }

  /** Synchronous: never waits for anything. */
  private log(kind: LogKind, msg: string) {
    const line = { t: this.deps.now(), kind, msg };
    this.lines = [...this.lines, line].slice(-KEEP_LOG);
    this.deps.log(line);
    this.deps.changed?.();
  }

  /**
   * Commits the grid and the sync marks as they are when the save runs, after every save requested before
   * it settled: two saves never overlap and the later one always carries the newer state. Rejects when the
   * commit failed; the caller then sends nothing that depends on it.
   */
  private save(): Promise<void> {
    const next = this.saving.then(async () => {
      if (!this.grid) return;
      await this.deps.save(this.grid, this.marks());
      const reports = this.unreported;
      this.unreported = [];
      // the save is committed: a report that throws must not make it look failed
      for (const report of reports) {
        try {
          report();
        } catch (e) {
          this.log("error", `reporting what a book check found failed: ${msg(e)}`);
        }
      }
      this.deps.changed?.();
    });
    this.saving = next.catch(() => undefined);
    return next;
  }

  private price(ticks: number) {
    return this.grid ? (ticks * usdPerTick(this.grid.market)).toFixed(4).replace(/\.?0+$/, "") : String(ticks);
  }

  private lotsText(lots: number) {
    return this.grid ? String(lots / 10 ** this.grid.market.baseLotsDecimals) : String(lots);
  }

  /**
   * Runs the grid's actions: a halt cancels everything; placements go out several to a transaction, the
   * transactions side by side. A failed place is only logged; the next book check repairs it.
   * Returns the signature of one confirmed placement (Start reads our trader id from it).
   */
  private async execute(actions: Action[], opts: { fast?: boolean } = {}): Promise<string | null> {
    if (!this.grid) return null;
    const halt = actions.find((a) => a.kind === "halt");
    if (halt) {
      this.log("halt", `HALT: ${halt.reason}. Cancelling all orders; the position is left as it is.`);
      if (!(await this.cancelForHalt(this.grid.config.symbol))) this.grid = withCancelFailed(this.grid);
      await this.save();
      return null;
    }
    const places = actions.filter((a): a is PlaceAction => a.kind === "place");
    const per = Math.max(1, this.deps.placePerTx ?? PLACE_PER_TX);
    const chunks: PlaceAction[][] = [];
    for (let i = 0; i < places.length; i += per) chunks.push(places.slice(i, i + per));
    let firstSignature: string | null = null;
    const send = async (chunk: PlaceAction[]): Promise<void> => {
      const r = await this.tryPlace(chunk, opts);
      if (r.ok) {
        firstSignature ??= r.signature;
        this.txSlot = Math.max(this.txSlot, r.slot);
      } else if (chunk.length > 1 && r.landed === "no") {
        // one bad order fails its whole transaction: send each alone so the good ones still land.
        // Only when it certainly did not land: sending again what may have landed would double the orders
        for (const a of chunk) await send([a]);
      } else {
        const what = chunk.length > 1 ? `${chunk.length} orders` : `${chunk[0]!.side} ${this.lotsText(chunk[0]!.lots)} @ ${this.price(chunk[0]!.priceTicks)}`;
        this.log("error", `place ${what} failed: ${r.error} (a book check looks at the book and retries shortly)`);
        this.deps.requestCheck();
      }
    };
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) await send(chunks[next++]!);
    };
    await Promise.all(Array.from({ length: Math.min(PLACE_CONCURRENCY, chunks.length) }, worker));
    return firstSignature;
  }

  private async tryPlace(chunk: PlaceAction[], opts: { fast?: boolean }): Promise<PlaceResult> {
    try {
      return await this.deps.place(chunk, opts);
    } catch (e) {
      return { ok: false, error: msg(e) };
    }
  }

  /** Sends a fill's counter order without holding the queue; `settle()` waits for it. */
  private fire(actions: Action[]) {
    if (!actions.length) return;
    const p: Promise<void> = this.execute(actions, { fast: true })
      .then(() => undefined, (e) => this.log("error", `counter order failed: ${msg(e)}`))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  private async cancelAll(symbol: string) {
    this.txSlot = Math.max(this.txSlot, await this.deps.cancelAll(symbol));
  }

  /** A halt's cancel-all, tried up to three more times 2 s apart. False when every attempt failed. Never rejects. */
  private async cancelForHalt(symbol: string): Promise<boolean> {
    for (let i = 0; i <= HALT_CANCEL_RETRIES; i++) {
      if (i > 0) await this.deps.sleep(RECHECK_MS);
      try {
        await this.cancelAll(symbol);
        return true;
      } catch (e) {
        this.log("error", `cancel all failed: ${msg(e)}${i < HALT_CANCEL_RETRIES ? `; trying again in ${RECHECK_MS / 1000} s` : ". The orders may still be on the book: press Stop to cancel them."}`);
      }
    }
    return false;
  }

  /**
   * Saves the new grid as `starting` before anything is placed, places its orders, and sets it `running` in
   * the same save that stores the trader id. A fill that arrives meanwhile waits in the queue until then.
   */
  start(cfg: GridConfig): Promise<{ ok: true } | { error: string }> {
    return this.run(async () => {
      if (this.grid?.status === "running" || this.grid?.status === "starting") return { error: "a grid is already running; stop it first" };
      // a halted grid ends as stopped (its row is never left halted behind a newer grid)
      if (this.grid?.status === "halted") return { error: "clear the halted grid first (Stop cancels its orders and lets you close or keep the position)" };
      await this.settle();
      const market = await this.deps.market(cfg.symbol);
      const mark = await this.deps.mark(cfg.symbol);
      const built = buildGrid(cfg, market, mark, this.deps.now());
      if ("error" in built) return built;
      // refused before anything on the market is touched
      const { collateralUsd } = await this.deps.readPosition(cfg.symbol, this.txSlot);
      const funds = this.deps.funds ? await this.deps.funds(cfg.symbol, mark) : { equityUsd: this.deps.equity?.() ?? null, allocatedUsd: this.deps.allocated?.() ?? 0, outsideMarginUsd: 0, unpriced: [] };
      const { unpriced } = funds;
      if (unpriced.length) {
        return { error: `cannot value your open ${unpriced.length > 1 ? `${unpriced.slice(0, -1).join(", ")} and ${unpriced.at(-1)} positions` : `${unpriced[0]} position`} right now (Phoenix's prices could not be read), so the bot cannot tell how much is free; try again in a moment` };
      }
      const markTicks = Math.round(mark / usdPerTick(market));
      // a long or short grid is checked with its opening booked at the mark, as it will hold it
      const check = startCheck(withOpening(built, markTicks, market.takerFee), markTicks, { equityUsd: funds.equityUsd ?? collateralUsd, allocatedUsd: funds.allocatedUsd, outsideMarginUsd: funds.outsideMarginUsd });
      if ("error" in check) return check;
      // clear anything left on the market (an earlier grid whose cancel failed), then measure from today's position
      await this.cancelAll(cfg.symbol);
      const base = await this.deps.readPosition(cfg.symbol, this.txSlot);
      const g: GridState = { ...built, status: "starting", basePositionLots: base.positionLots };
      const prev = { grid: this.grid, marks: this.marks(), lastTicks: this.lastTicks };
      this.grid = g;
      this.fillSlot = 0;
      this.lastTicks = null;
      this.stopping = false;
      this.stopRetryAt = 0;
      this.stopOwed = null;
      this.stopUnsaved = false;
      this.haltedStopNoted = new Set();
      this.checkedSlot = 0;
      this.lastLookAt = this.deps.now();
      try {
        await this.save();
      } catch (e) {
        // nothing is placed for a grid that was never stored
        this.grid = prev.grid;
        this.setMarks(prev.marks);
        this.lastTicks = prev.lastTicks;
        this.log("error", `start failed: could not save the grid: ${msg(e)}`);
        return { error: `could not save the grid: ${msg(e)}` };
      }
      if (base.positionLots !== 0) this.log("start", `existing position of ${this.lotsTextFor(market, base.positionLots)} is the grid's starting point`);
      this.log("start", `start ${cfg.symbol} ${cfg.mode ?? "neutral"} ${cfg.lower}–${cfg.upper}, ${cfg.levels} levels, ${this.lotsText(g.sizeLots)} per order, mark ${mark}`);
      const opening = openingOrder(g);
      if (opening) {
        const refused = await this.openPosition(g, opening, markTicks);
        if (refused) return refused;
      }
      const signature = await this.execute(initialActions(g));
      // a read that throws is the same as an id that can't be found: halt, never run without one
      const traderId = signature ? await this.deps.resolveTraderId(cfg.symbol, signature).catch((e) => (this.log("error", `could not read our trader id: ${msg(e)}`), null)) : null;
      if (traderId !== null) {
        this.grid = { ...this.grid!, traderId, status: "running" };
        try {
          await this.save();
          this.log("start", `orders placed; trader id ${traderId}`);
          return { ok: true };
        } catch (e) {
          // a grid whose running state is not stored is not run: its orders come off as for a failed start
          this.log("error", `could not save the running grid: ${msg(e)}`);
        }
      }
      return this.haltStart(g, traderId === null ? "could not find our orders on the book after placing them (trader id unknown)" : "could not save the grid once its orders were placed");
    });
  }

  /**
   * A long or short grid's opening order, before any of its limit orders. Null when it filled (the fill is booked
   * and the grid goes on to place its orders); otherwise what Start returns: a refused order bought nothing and
   * the grid ends stopped (`open-failed`); an unconfirmed one halts the grid with no halt position, so its close
   * finds the opening if it landed and nothing if it did not.
   */
  private async openPosition(g: GridState, o: { side: Side; lots: number }, markTicks: number): Promise<{ error: string } | null> {
    const { symbol } = g.config;
    const ticks = this.deps.openMaxTicks ?? 3;
    const what = `the opening ${o.side} of ${this.lotsText(o.lots)}`;
    const best = o.side === "buy" ? "best ask" : "best bid";
    this.log("start", `opening: ${o.side} ${this.lotsText(o.lots)} at most ${ticks} ticks past the ${best}`);
    const r = await this.deps.openMarket(symbol, o.side, o.lots).catch((e): { ok: false; error: string; mayLand?: boolean } => ({ ok: false, error: msg(e), mayLand: true })); // a throw: not known whether it was sent
    if (r.ok) {
      this.txSlot = Math.max(this.txSlot, r.slot);
      this.log("start", `opened: ${o.side} ${this.lotsText(o.lots)} → ${r.signature}`);
      await this.recordOpen(symbol, r.signature, markTicks);
      return null;
    }
    if (r.mayLand) {
      const reason = `${what} was sent but not confirmed (${r.error}); it may still land`;
      this.deps.alert?.("close-unconfirmed", `${symbol}: ${reason}. The grid halted before placing its orders: check the position, then Stop (with close) to close the opening if it landed.`);
      // booked at its level until a close shows whether it landed, so the P&L shows no profit the grid never made
      this.grid = bookPendingOpening(this.grid!);
      return this.haltStart(g, reason, { noHaltPosition: true });
    }
    const reason = `${what} did not fill within ${ticks} ticks of the ${best} (${r.error}): nothing was bought. The book may be too thin there; try again or use a smaller size`;
    this.grid = { ...this.grid!, status: "stopped", stoppedBy: "open-failed", closed: true, haltReason: reason };
    this.log("start", `start refused: ${reason}`);
    await this.save().catch((e) => this.log("error", `could not save the refused grid: ${msg(e)}`));
    return { error: reason };
  }

  /** Books the opening order's fill on the grid (taker), or, when it can't be read, the opening at the mark. */
  private async recordOpen(symbol: string, signature: string, markTicks: number) {
    const g = this.grid!;
    const f = await this.deps.takerFill(symbol, signature).catch((e) => (this.log("error", `could not read the opening's fill: ${msg(e)}`), null));
    const o = openingOrder(g)!;
    if (f && f.lots > 0) {
      const avgTicks = f.quoteUsd / (f.lots / 10 ** g.market.baseLotsDecimals) / usdPerTick(g.market);
      const fee = f.feeUsd !== undefined ? { usd: f.feeUsd } : { rate: g.market.takerFee };
      this.grid = withFill(g, f.side, avgTicks, f.lots, fee);
      this.addFills([{ t: this.deps.now(), side: f.side, priceTicks: Math.round(avgTicks * 1e6) / 1e6, lots: f.lots, counter: null, via: "open", sig: signature, seq: `open:${signature}` }]);
    } else {
      this.log("start", "the opening's fill could not be read: its entry price is estimated at the mark");
      this.grid = withOpening(g, markTicks, g.market.takerFee);
      this.addFills([{ t: this.deps.now(), side: o.side, priceTicks: markTicks, lots: o.lots, counter: null, via: "open", sig: signature, seq: `open:${signature}` }]);
    }
    await this.save().catch((e) => this.log("error", `could not save the opening's fill: ${msg(e)}`));
  }

  /** The position read for a startup halt, after its cancel; null when it can't be read (its close then falls back). */
  private async haltPosition(symbol: string): Promise<number | null> {
    try {
      return (await this.deps.readPosition(symbol, this.txSlot)).positionLots;
    } catch (e) {
      this.log("error", `could not read the position for the halt: ${msg(e)}`);
      return null;
    }
  }

  /** A Start that can't go on: its orders are cancelled and the grid halts with kind `startup`. */
  private async haltStart(g: GridState, reason: string, opts: { noHaltPosition?: boolean } = {}): Promise<{ error: string }> {
    const cancelled = await this.cancelForHalt(g.config.symbol);
    // no halt position: an opening order that may land after any read is found by the expected position instead
    const haltPositionLots = opts.noHaltPosition ? null : await this.haltPosition(g.config.symbol);
    this.grid = { ...this.grid!, status: "halted", haltKind: "startup", haltReason: reason, haltPositionLots };
    if (!cancelled) this.grid = withCancelFailed(this.grid);
    this.log("halt", `HALT: ${this.grid.haltReason}`);
    await this.save().catch((e) => this.log("error", `could not save the halted grid: ${msg(e)}`));
    return { error: reason };
  }

  /**
   * Cancels every order and stops; also clears a halted grid whose own cancel failed. With `close`, then
   * closes the grid's part of the position at market, or the whole position when it halted because the
   * position changed outside the grid (CEX-style stop). A failed close never un-stops the grid.
   */
  stop(opts: { close?: boolean } = {}): Promise<{ ok: true; closed?: CloseResult }> {
    return this.run(() => this.stopNow(opts, "user"));
  }

  private async stopNow(opts: { close?: boolean }, by: NonNullable<GridState["stoppedBy"]>): Promise<{ ok: true; closed?: CloseResult }> {
    const g = this.grid;
    if (!g || g.status === "stopped") return { ok: true as const };
    await this.settle();
    // one last look while the orders still rest: fills nothing has reported yet are booked with the book
    // as evidence. Nothing is placed, and a state the grid can't explain is left as it is
    if (g.status === "running" && g.traderId !== null) {
      await this.guard("the last book check", async () => {
        const { r, slot } = await this.readAndReconcile(this.grid!);
        if (!r.actions.some((a) => a.kind === "halt")) this.absorb(this.grid!, r.state, slot);
      });
    }
    // cancelled first: a grid stored as stopped while its orders still rest would leave them unwatched
    await this.cancelAll(g.config.symbol);
    const live = this.grid!;
    this.grid = { ...live, status: "stopped", stoppedBy: by };
    try {
      // the close is sent only once the stop is stored
      await this.save();
    } catch (e) {
      // not stopped until stored: Stop can be pressed again (its orders are already off the book). A running grid
      // remembers it, so its next check, finding the book empty, halts saying why
      this.grid = live;
      if (live.status === "running") this.stopUnsaved = true;
      throw e;
    }
    // a stored stop, the user's or a stop price's, settles a stop that was owed
    this.stopOwed = null;
    this.stopRetryAt = 0;
    this.stopUnsaved = false;
    if (!opts.close) {
      this.log("stop", "stopped: all orders cancelled, position left as it is");
      return { ok: true as const };
    }
    this.log("stop", "stopped: all orders cancelled; closing the position at market");
    const whole = g.haltKind === "position";
    // a halted grid's part is known only while the position is the one it expects: a trade by hand during the halt is not its
    const closed = await this.close(g.config.symbol, whole ? null : g.basePositionLots, g.status === "halted" && !whole ? haltedPosition(g) : undefined);
    if ("nothing" in closed && closed.nothing === NOT_EXPECTED) this.log("close", `nothing closed: ${NOT_EXPECTED}`);
    return { ok: true as const, closed };
  }

  /**
   * A trade on `symbol` at `priceTicks` (every trade the stream sees). Marks the P&L, and when the price
   * reaches one of the grid's stop prices, stops the grid and closes its position at market. A halted grid's stop
   * prices apply too (`stopHaltedAtPrice`), except after a halt caused by the position changing outside the grid,
   * when the bot only says so, once per stop side.
   */
  onPrice(symbol: string, priceTicks: number) {
    const g = this.grid;
    if (!g || g.config.symbol !== symbol || !(priceTicks > 0)) return;
    this.lastTicks = priceTicks;
    if ((g.status !== "running" && g.status !== "halted") || this.stopping) return;
    const by = stopTrigger(g.config, priceTicks * usdPerTick(g.market));
    if (!by) return;
    if (g.status === "halted" && !closesAtStop(g)) {
      if (this.haltedStopNoted.has(by)) return;
      this.haltedStopNoted.add(by);
      const why = g.haltKind === "position" ? "because its position changed outside it" : "for a reason this version of the bot did not record";
      this.log("stop", `STOP PRICE reached: ${symbol} traded at ${this.price(priceTicks)}; the grid halted ${why}, so its position is not closed`);
      this.deps.alert?.("stop-triggered", `Stop price reached on ${symbol} at ${this.price(priceTicks)}, but this grid halted ${why}, so the bot will not close it for you. Close it from the Position view if you want out.`);
      return;
    }
    // a failed attempt (the store down, the chain unreachable) is not repeated on every trade
    if (this.deps.now() < this.stopRetryAt) return;
    this.stopping = true;
    void this.run(() => (g.status === "halted" ? this.stopHaltedAtPrice(by, priceTicks) : this.stopAtPrice(by, priceTicks)));
  }

  /**
   * A halted grid's stop price was reached (`onPrice`, on the queue's turn): its orders are cancelled first only when
   * the halt's own cancel failed; the position is read: back at the base there is nothing to close; when it is not
   * what it was when the grid halted (`haltedPosition`), nothing is closed (`unknownPart`); otherwise the grid's
   * part (that position less the base) is closed at market with the same retries as
   * a running grid's stop, and the grid is stored stopped. Unlike a running grid it is stopped only once the close
   * went through (or there was nothing to close): a failed close leaves it halted, its stop owed and tried again by a
   * trade beyond the stop after 30 s (150 s after a close that may still land). Never rejects.
   */
  private async stopHaltedAtPrice(by: "stop-below" | "stop-above", priceTicks: number): Promise<void> {
    this.stopping = true;
    const g = this.grid;
    const symbol = g?.config.symbol ?? "";
    const at = this.price(priceTicks);
    const owe = (ms: number) => {
      this.stopRetryAt = this.deps.now() + ms;
      this.stopOwed = by;
    };
    try {
      if (g === null || g.status !== "halted") return;
      const side = by === "stop-below" ? "at or below" : "at or above";
      this.log("stop", `STOP PRICE reached: ${symbol} traded at ${at}, ${side} the stop. Closing the halted grid's position.`);
      await this.settle();
      if (cancelFailed(g)) {
        await this.cancelAll(symbol);
        this.grid = { ...this.grid!, haltReason: g.haltReason!.slice(0, -CANCEL_FAILED_TAIL.length) };
      }
      // the grid's part is known only while the position is what it was when the grid halted. Back at the base
      // (an earlier close that "may still land" did), there is nothing to close
      const expected = haltedPosition(g);
      const pos = (await this.deps.readPosition(symbol, this.txSlot)).positionLots;
      let c: CloseResult;
      if (pos === (g.basePositionLots ?? 0)) c = { nothing: "nothing to close" };
      else if (pos !== expected) return await this.unknownPart(by, at, pos, expected);
      else {
        c = await this.close(symbol, g.basePositionLots, expected);
        for (let i = 0; i < STOP_CLOSE_RETRIES && "error" in c && !c.mayLand; i++) {
          await this.deps.sleep(RECHECK_MS);
          this.log("close", `close after the stop price failed; trying again (${i + 2} of ${STOP_CLOSE_RETRIES + 1})`);
          c = await this.close(symbol, g.basePositionLots, expected);
        }
      }
      if ("nothing" in c && c.nothing === NOT_EXPECTED) return await this.unknownPart(by, at, null, expected);
      if ("error" in c) {
        const wait = c.mayLand ? UNCONFIRMED_CLOSE_WAIT_MS : STOP_RETRY_MS;
        owe(wait);
        this.log("error", `the halted grid's close at the stop price failed: ${c.error}. Tried again on the next trade beyond the stop after ${wait / 1000} s; or press Stop.`);
        this.deps.alert?.("stop-triggered", `Stop price reached: ${symbol} traded at ${at}. The halted grid's position could not be closed: the close ${c.mayLand ? `was sent but not confirmed (${c.error}): it may still land` : `FAILED (${c.error}): the position is still open`}. The bot tries again on the next trade beyond the stop price after ${wait / 1000} s; or press Stop.`);
        return;
      }
      const live = this.grid!;
      this.grid = { ...live, status: "stopped", stoppedBy: by };
      try {
        await this.save();
      } catch (e) {
        this.grid = live;
        throw e;
      }
      this.stopOwed = null;
      this.stopRetryAt = 0;
      this.log("stop", "stopped at the stop price: the halted grid's position was closed");
      const outcome = "nothing" in c ? "The halted grid was stopped; there was no position to close." : `The halted grid's position was closed: ${this.lotsText(c.lots)} ${symbol} at market.`;
      this.deps.alert?.("stop-triggered", `Stop price reached: ${symbol} traded at ${at}. ${outcome}`);
    } catch (e) {
      owe(STOP_RETRY_MS);
      this.log("error", `stop at the stop price failed: ${msg(e)}. The grid is still halted: press Stop (tried again after ${STOP_RETRY_MS / 1000} s, on the next trade beyond the stop).`);
      this.deps.alert?.("stop-triggered", `Stop price reached on ${symbol}, but stopping the halted grid failed: ${msg(e)}. Press Stop.`);
    } finally {
      this.stopping = false;
    }
  }

  /**
   * A halted grid's stop price was reached but the position (`pos`, null when only the close's own read saw it) is
   * not `expected`, what it was when the grid halted, so the grid's part is not known. Nothing is closed; the grid
   * stays halted, now as a `position` halt (the page's halt alert says so and its later stop prices only note it),
   * and one `stop-triggered` alert says so. Kept in memory even when its save fails.
   */
  private async unknownPart(by: "stop-below" | "stop-above", at: string, pos: number | null, expected: number): Promise<void> {
    const g = this.grid!;
    const symbol = g.config.symbol;
    const reason = `${pos === null ? "the position" : `position ${pos} lots`} is not the ${expected} lots it was when the grid halted; the grid's part of it is not known`;
    this.grid = { ...g, haltKind: "position", haltReason: cancelFailed(g) ? `${reason}${CANCEL_FAILED_TAIL}` : reason };
    this.haltedStopNoted.add(by);
    this.stopOwed = null;
    this.stopRetryAt = 0;
    this.log("halt", `HALT: ${reason}. Stop price reached at ${at}: nothing is closed (the grid's part of the position is not known).`);
    const now = pos === null ? "" : ` (${this.lotsTextFor(g.market, pos)} ${symbol})`;
    this.deps.alert?.("stop-triggered", `Stop price reached on ${symbol} at ${at}, but your ${symbol} position${now} is not what it was when the grid halted (${this.lotsTextFor(g.market, expected)} ${symbol}), so the grid's part of it is not known: the bot closed nothing. Close it from the Position view if you want out.`);
    try {
      await this.save();
    } catch (e) {
      this.log("error", `could not save the grid's new halt reason: ${msg(e)} (it stays halted in memory; nothing is closed)`);
    }
  }

  /**
   * Stops the grid because a stop price was reached and closes its position (with retries), on the queue's
   * turn. `priceTicks`: the trade that reached it; null when a book check retries a stop that is owed.
   * A failure makes the stop owed and waits 30 s before the next attempt. Never rejects.
   */
  private async stopAtPrice(by: "stop-below" | "stop-above", priceTicks: number | null): Promise<void> {
    this.stopping = true;
    const g = this.grid;
    const symbol = g?.config.symbol ?? "";
    try {
      if (g !== null && g.status === "running") {
        const side = by === "stop-below" ? "at or below" : "at or above";
        const at = priceTicks === null ? null : this.price(priceTicks);
        this.log(
          "stop",
          at !== null
            ? `STOP PRICE reached: ${symbol} traded at ${at}, ${side} the stop. Stopping the grid and closing its position.`
            : `STOP PRICE reached earlier (${side} the stop) and the stop is still owed: stopping the grid and closing its position.`,
        );
        const r = await this.stopNow({ close: true }, by);
        let c = r.closed;
        // a fast market is when a stop fires and when a capped close misses: try again from a fresh book.
        // Never after "may still land": that one may yet close the position by itself
        for (let i = 0; i < STOP_CLOSE_RETRIES && c && "error" in c && !c.mayLand; i++) {
          await this.deps.sleep(RECHECK_MS);
          this.log("close", `close after the stop price failed; trying again (${i + 2} of ${STOP_CLOSE_RETRIES + 1})`);
          c = await this.close(symbol, g.basePositionLots);
        }
        const outcome = !c ? "" : "error" in c ? ` The close FAILED (${c.error}): the position is still open.` : "nothing" in c ? " There was no position to close." : ` Closed ${this.lotsText(c.lots)} at market.`;
        this.deps.alert?.("stop-triggered", `Stop price reached: ${symbol}${at !== null ? ` traded at ${at}` : ""}. The grid was stopped and its orders cancelled.${outcome}`);
      }
    } catch (e) {
      this.stopRetryAt = this.deps.now() + STOP_RETRY_MS;
      this.stopOwed = by;
      this.log("error", `stop at the stop price failed: ${msg(e)}. The grid may still be running: press Stop (tried again after ${STOP_RETRY_MS / 1000} s, on the next book check or trade beyond the stop).`);
      this.deps.alert?.("stop-triggered", `Stop price reached on ${symbol}, but stopping failed: ${msg(e)}. Press Stop.`);
    } finally {
      this.stopping = false;
    }
  }

  /** Flattens the whole position on `symbol` (the CEX Positions-tab close). Refused while a grid runs there. */
  closePosition(symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }> {
    return this.run(async () => {
      if ((this.grid?.status === "running" || this.grid?.status === "starting") && this.grid.config.symbol === symbol) return { status: 409 as const, error: "stop the grid first: it is running on this market" };
      await this.settle();
      const pos = await this.deps.readPosition(symbol, this.txSlot);
      if (pos.positionLots === 0) return { status: 400 as const, error: "no position" };
      await this.cancelAll(symbol);
      return this.close(symbol, null);
    });
  }

  /**
   * One reduce-only market order. `base` = the position held before the grid (close only the grid's part),
   * or null to close the whole position; `expected`: the position the grid expects, when nothing is closed unless the
   * position is that (`closePlan`). Reads the settled position first so the size is exact.
   */
  private async close(symbol: string, base: number | null, expected?: number): Promise<CloseResult> {
    try {
      const pos = (await this.deps.readPosition(symbol, this.txSlot)).positionLots;
      const plan = closePlan(pos, base, expected);
      if ("nothing" in plan) {
        // an opening whose outcome was unknown, and the position is back at the base: it never landed
        const g = this.grid;
        if (g && g.config.symbol === symbol && hasPendingOpening(g) && pos === (g.basePositionLots ?? 0)) {
          this.grid = unbookPendingOpening(g);
          this.log("close", "the opening order never landed: its booking is taken back");
          await this.save().catch((e) => this.log("error", `could not save the grid: ${msg(e)}`));
        }
        return plan;
      }
      const { side, lots } = plan;
      const r = await this.deps.closeMarket(symbol, side, lots);
      if (!r.ok) {
        if (r.mayLand) {
          this.log("close", `close sent but unconfirmed: ${r.error}. It may still land: check the position before retrying.`);
          this.deps.alert?.("close-unconfirmed", `Close of ${this.lotsText(lots)} ${symbol} sent but not confirmed (${r.error}). It may still land: check the position before retrying.`);
          return { error: r.error, mayLand: true };
        }
        this.log("close", `close failed: ${r.error}. The position is unchanged.`);
        this.deps.alert?.("close-failed", `Close of ${this.lotsText(lots)} ${symbol} failed: ${r.error}. The position is still open.`);
        return { error: r.error };
      }
      this.txSlot = Math.max(this.txSlot, r.slot);
      this.view = { ...this.view, positionLots: pos + (side === "buy" ? lots : -lots), at: this.deps.now() };
      this.log("close", `close: ${side} ${this.lotsText(lots)} @ market (reduce-only) → ${r.signature}`);
      await this.recordClose(symbol, r.signature);
      return { lots, side, signature: r.signature };
    } catch (e) {
      this.log("error", `close failed: ${msg(e)}. The position is unchanged.`);
      return { error: msg(e) };
    }
  }

  /** Never rejects: a failure is logged and the next book check repairs what it left. */
  onFill(f: EngineFill): Promise<void> {
    return this.run(() => this.guard("fill handling", () => this.applyStreamFill(f)));
  }

  private async guard(what: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (e) {
      this.log("error", `${what} failed: ${msg(e)}`);
    }
  }

  /**
   * Applies a stream fill and saves it; its counter order is sent only once that save resolved. A save that
   * fails puts the grid back as it was (nothing applied, nothing sent) and asks for a book check, which
   * finds the fill on the chain.
   */
  private async applyStreamFill(f: EngineFill) {
    // `starting` never gets here: Start holds the queue until the grid is running (or halted)
    if (!this.grid || this.grid.status !== "running") return;
    if (f.slot <= this.checkedSlot) return; // the last book check already counted it
    const before = this.grid.e;
    const s0 = this.grid;
    const fillSlot0 = this.fillSlot;
    const r = applyFill(s0, f);
    if (r.state !== s0) this.fillSlot = Math.max(this.fillSlot, f.slot);
    // a stop is owed: the grid is being stopped, so the fill is booked and no counter order is placed
    const owed = this.stopOwed !== null;
    const placed = owed ? undefined : r.actions.find((a): a is PlaceAction => a.kind === "place");
    const record: FillRecord = { t: this.deps.now(), side: f.side, priceTicks: f.priceTicks, lots: f.lots, counter: placed ? { side: placed.side, priceTicks: placed.priceTicks } : null, sig: f.seq.split(":")[0]!, seq: f.seq };
    this.grid = r.state;
    if (r.state !== s0) this.addFills([record]);
    if (f.positionAfterLots !== undefined) {
      // the event says where the position stands: show it without a read, and check now if the grid can't explain it
      this.view = { ...this.view, positionLots: f.positionAfterLots, at: this.deps.now() };
      if (r.state !== s0 && f.positionAfterLots !== expectedPosition(r.state)) {
        this.log("fill", `fill: position ${this.lotsText(f.positionAfterLots)} is not what the grid expects; checking the book now`);
        this.deps.requestCheck();
      }
    }
    try {
      await this.save();
    } catch (e) {
      this.grid = s0;
      this.fillSlot = fillSlot0;
      this.deps.requestCheck();
      throw e;
    }
    if (r.state.e === before && !r.actions.length) {
      this.log("fill", `partial fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}`);
      return;
    }
    if (owed) {
      this.log("fill", `fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}; no counter order: the grid is being stopped (its stop price was reached)`);
      return;
    }
    this.log("fill", `fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}${placed ? ` → ${placed.side} @ ${this.price(placed.priceTicks)}` : ""}`);
    // sent without waiting for it to confirm: the next fill's counter order must not queue behind this one
    this.fire(r.actions);
  }

  private async readAndReconcile(g: GridState) {
    // the book no older than our last order; the position no older than the book: a fill between the
    // two reads can only make the check halt (and re-read), never double an order
    const book = await this.deps.readBook(g.config.symbol, g.traderId!, Math.max(this.txSlot, this.fillSlot));
    const pos = await this.deps.readPosition(g.config.symbol, book.slot);
    this.view = { midTicks: book.midTicks, positionLots: pos.positionLots, collateralUsd: pos.collateralUsd, at: this.deps.now() };
    const r0 = reconcile(g, book.orders, pos.positionLots);
    // a halt keeps the position this check read: a halted grid's close measures from it (`haltedPosition`)
    const r = r0.state.status === "halted" && r0.state !== g ? { ...r0, state: { ...r0.state, haltPositionLots: pos.positionLots } } : r0;
    // an empty book after a Stop that cancelled the orders but could not be stored: say so, not "wrong trader id"
    if (this.stopUnsaved && book.orders.length === 0 && r.state.status === "halted" && r.state.haltKind === "book") {
      return { r: { state: { ...r.state, haltReason: STOP_UNSAVED_REASON }, actions: r.actions.map((a) => (a.kind === "halt" ? { ...a, reason: STOP_UNSAVED_REASON } : a)) }, slot: pos.slot };
    }
    return { r, slot: pos.slot };
  }

  /** Never rejects: a failed read is logged and the next check tries again. */
  check(): Promise<void> {
    return this.run(() => this.guard("book check", () => this.reconcileNow()));
  }

  private async reconcileNow() {
    if (this.grid?.status === "halted") return this.haltedLook(this.grid);
    {
      const g = this.grid;
      if (!g || g.status !== "running" || g.traderId === null) return;
      // a stop-price attempt failed: its orders are off the book although the grid still runs in memory. A
      // check would halt on the empty book or place orders beyond the stop. It reads nothing until the wait
      // is over, then tries the stop again itself: with the stream down no trade would
      if (this.stopOwed) {
        if (this.deps.now() >= this.stopRetryAt && !this.stopping) await this.stopAtPrice(this.stopOwed, null);
        return;
      }
      await this.settle();
      let { r, slot } = await this.readAndReconcile(g);
      if (r.actions.some((a) => a.kind === "halt")) {
        // two reads at different slots can disagree for a moment: confirm before stopping
        await this.deps.sleep(RECHECK_MS);
        ({ r, slot } = await this.readAndReconcile(g));
      }
      const prev = { grid: this.grid, marks: this.marks() };
      const queued = this.unreported.length;
      this.absorb(g, r.state, slot);
      const mine = this.unreported.slice(queued);
      try {
        await this.save();
      } catch (e) {
        // nothing the check found is kept or acted on: the next check finds it again. Reports queued
        // before it (a stop whose save failed) stay for the next save that commits
        this.grid = prev.grid;
        this.setMarks(prev.marks);
        this.unreported = this.unreported.filter((r) => !mine.includes(r));
        throw e;
      }
      // a committed check has taken the book as it is: the unsaved Stop's mark has served its purpose
      this.stopUnsaved = false;
      const places = r.actions.filter((a) => a.kind === "place").length;
      if (places && !r.actions.some((a) => a.kind === "halt")) this.log("check", `book check: placing ${places} missing order${places > 1 ? "s" : ""}`);
      await this.execute(r.actions);
      this.refreshFunding();
      // a stop price the stream never showed a trade at (the stream was down): the book's mid reached it
      if (this.view.midTicks !== null && this.grid?.status === "running") this.onPrice(g.config.symbol, this.view.midTicks);
    }
  }

  /**
   * A halted grid's book check: with a stop price that can close (`closesAtStop`), the book's mid is read and taken
   * as a trade at that price (`onPrice`), so its stop prices apply while the stream is down, as a running grid's
   * check does; but only when the book has both sides, is not crossed, and has a spread of at most 1 % of the mid (otherwise this period
   * is skipped, with a log line). Nothing else is read, placed or changed; otherwise nothing is read.
   */
  private async haltedLook(g: GridState) {
    if ((g.config.stopBelow === undefined && g.config.stopAbove === undefined) || !closesAtStop(g) || this.stopping) return;
    const book = await this.deps.readBook(g.config.symbol, g.traderId ?? 0, this.txSlot);
    this.view = { ...this.view, midTicks: book.midTicks, at: this.deps.now() };
    const mid = book.midTicks;
    const top = book.top;
    if (mid === null || !top || top.askTicks <= top.bidTicks || top.askTicks - top.bidTicks > HALTED_MAX_SPREAD * mid) {
      const why = mid === null || !top ? "the book has no bid or no ask" : top.askTicks <= top.bidTicks ? `it is crossed (${this.price(top.bidTicks)} bid, ${this.price(top.askTicks)} ask)` : `its spread ${this.price(top.bidTicks)}–${this.price(top.askTicks)} is over ${HALTED_MAX_SPREAD * 100} % of the mid`;
      this.log("check", `book check: the book's mid is not used for the halted grid's stop prices this time: ${why}`);
      return;
    }
    if (this.grid === g) this.onPrice(g.config.symbol, mid);
  }

  /**
   * Takes a book check's result as the grid's state, booking the fills and partial fills it found. The
   * missed-fills alert and log line wait for the next committed save (`unreported`).
   */
  private absorb(g: GridState, state: GridState, slot: number) {
    this.checkedSlot = Math.max(this.checkedSlot, slot);
    this.grid = state;
    const since = this.lastLookAt;
    this.lastLookAt = this.deps.now();
    const t = this.deps.now();
    const p = partialsFound(g, state, t);
    if (p.records.length) {
      // the levels partialsFound visits, in its order: one record each
      const levels = Object.entries(state.resting).filter(([k, a]) => {
        const b = g.resting[Number(k)];
        return b && b.side === a.side && b.priceTicks === a.priceTicks && b.remainingLots > a.remainingLots;
      }).map(([k]) => k);
      this.grid = { ...this.grid, cashUsd: (this.grid.cashUsd ?? 0) + p.cashUsd, feesUsd: (this.grid.feesUsd ?? 0) + p.feesUsd };
      this.addFills(p.records.map((r, i) => ({ ...r, since, seq: `book:${t}:p${levels[i] ?? `n${i}`}` })));
    }
    if (state.e === g.e) return;
    const m = missedFills(g, state, t);
    const n = m.records.length;
    this.grid = { ...this.grid, roundTrips: this.grid.roundTrips + m.roundTrips, spreadUsd: this.grid.spreadUsd + m.spreadUsd, cashUsd: (this.grid.cashUsd ?? 0) + m.cashUsd, feesUsd: (this.grid.feesUsd ?? 0) + m.feesUsd };
    // missedFills visits the levels one by one from the old empty level towards the new one
    const down = state.e < g.e;
    this.addFills(m.records.map((r, i) => ({ ...r, since, seq: `book:${t}:${down ? g.e - 1 - i : g.e + 1 + i}` })));
    this.unreported.push(() => {
      this.deps.missedFills?.(n, since);
      this.log("check", `book check: fills the stream missed, grid moved from level ${g.e} to ${state.e}`);
    });
  }

  /**
   * Reads the market's funding since the grid started, off the queue (Phoenix's API, not the RPC). The
   * figure is applied and saved on the queue, so it never lands between a change and that change's save.
   */
  private refreshFunding() {
    const g = this.grid;
    if (!g || !this.deps.funding) return;
    void this.deps.funding(g.config.symbol, g.startedAt).then(
      (usd) =>
        this.run(async () => {
          if (usd === null || !this.grid || this.grid.startedAt !== g.startedAt || this.grid.fundingUsd === usd) return;
          const prev = this.grid;
          this.grid = { ...this.grid, fundingUsd: usd };
          try {
            await this.save();
          } catch (e) {
            if (this.grid.fundingUsd === usd) this.grid = { ...this.grid, fundingUsd: prev.fundingUsd };
            this.log("error", `could not save the funding figure: ${msg(e)}`);
          }
        }),
      () => undefined,
    );
  }

  /** On process start: pick up a saved grid and check it against the chain. Never rejects. */
  async resume(): Promise<void> {
    await this.run(() =>
      this.guard("resume", async () => {
        const loaded = await this.deps.load();
        if (!loaded) return;
        const s = loaded.state;
        // grids saved before fill records, halt kinds, P&L and record seqs existed
        this.grid = withPnlFields({ ...s, fills: withSeqs(s.fills ?? []), haltKind: s.haltKind ?? null, basePositionLots: s.basePositionLots ?? 0 });
        this.setMarks(loaded.sync);
        const g = this.grid;
        // a running grid with no trader id was saved during Start by a version without `starting`
        if (g.status === "starting" || (g.status === "running" && g.traderId === null)) {
          // the process stopped during Start: its orders were never tracked
          // cancelled first: Start's orders must come off even when the store is down
          const cancelled = await this.cancelForHalt(g.config.symbol);
          const reason = "the process stopped while the grid was starting";
          // a long or short grid whose opening has no recorded fill: it may have landed. Booked at its level, with no
          // halt position, so a close finds it if it landed and takes the booking back if it did not
          const pending = g.status === "starting" && openingOrder(g) !== null && !g.fills.some((f) => f.via === "open");
          const base = pending ? bookPendingOpening(g) : g;
          this.grid = withCancelFailed({ ...base, status: "halted", haltKind: "startup", haltReason: cancelled ? `${reason}; its orders were cancelled` : reason, haltPositionLots: pending ? null : await this.haltPosition(g.config.symbol) }, cancelled);
          this.log("halt", `HALT: ${this.grid.haltReason}`);
          await this.save().catch((e) => this.log("error", `could not save the halted grid: ${msg(e)}`));
          return;
        }
        if (g.status === "running") this.log("start", `resumed ${g.config.symbol} grid at level ${g.e}`);
      }),
    );
    await this.check();
  }

  private lotsTextFor(m: { baseLotsDecimals: number }, lots: number) {
    return String(lots / 10 ** m.baseLotsDecimals);
  }
}

/** A halted grid whose own cancel-all failed: its reason says so (stored with it), and its alert asks for Stop. */
function withCancelFailed(g: GridState, cancelled = false): GridState {
  return cancelled || cancelFailed(g) ? g : { ...g, haltReason: `${g.haltReason ?? "halted"}${CANCEL_FAILED_TAIL}` };
}
const cancelFailed = (g: GridState) => g.haltReason?.endsWith(CANCEL_FAILED_TAIL) === true;
/** A halted grid whose stop prices close its part of the position: not after a halt caused by the position changing outside it (nor an unrecorded one). */
const closesAtStop = (g: GridState) => g.haltKind === "book" || g.haltKind === "order" || g.haltKind === "startup";

/** Records saved before every record had a `seq` get the store's fallback key (`fillKey`), once: it is kept from then on. */
const withSeqs = (fills: FillRecord[]): FillRecord[] => fills.map((f, i) => (f.seq ? f : { ...f, seq: fillKey(f, i) }));

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
