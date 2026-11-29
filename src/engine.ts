import { closePlan } from "./closePlan.js";
import type { PerpMarket } from "./phoenix/types.js";
import { type Action, type Side, type Fill, type FillRecord, type GridConfig, type GridState, type OurOrder, type PlaceAction, applyFill, buildGrid, expectedPosition, gridPnl, initialActions, missedFills, reconcile, stopTrigger, usdPerTick, withFill, withPnlFields } from "./grid.js";
import { startRisk } from "./risk.js";

/** Everything the engine does to the outside world; main.ts wires the real ones. */
export interface EngineDeps {
  now(): number;
  market(symbol: string): Promise<PerpMarket>;
  mark(symbol: string): Promise<number>;
  /**
   * Places every order of `actions` in ONE transaction (all land or none); `slot` = the slot it confirmed
   * in. `fast`: send at once, without simulating first (a fill's counter order).
   */
  place(actions: PlaceAction[], opts?: { fast?: boolean }): Promise<{ ok: true; signature: string; slot: number } | { ok: false; error: string }>;
  /** How many orders fit in one transaction (compute is the limit: about 300k units an order). Default 4. */
  placePerTx?: number;
  /** Our trader's book id from one of our confirmed placements; null when it can't be found. */
  resolveTraderId(symbol: string, signature: string): Promise<number | null>;
  /** Cancels every order on the market; resolves with the slot the cancel confirmed in. */
  cancelAll(symbol: string): Promise<number>;
  /** One reduce-only, fill-or-kill market order (capped 50 bps through the top of book). */
  /** `mayLand`: sent, but its status could not be read; it may still land. */
  closeMarket(symbol: string, side: Side, lots: number): Promise<{ ok: true; signature: string; slot: number } | { ok: false; error: string; mayLand?: boolean }>;
  /** Our taker fill in a confirmed transaction (`quoteUsd` = its total value, `feeUsd` = its fee); null when it has none. */
  takerFill(symbol: string, signature: string): Promise<{ side: Side; lots: number; quoteUsd: number; feeUsd?: number } | null>;
  /** Funding paid (−) or received (+) on the market since `sinceMs`; null when it can't be read. */
  funding?(symbol: string, sinceMs: number): Promise<number | null>;
  /** Our orders, read from a node at `minSlot` or later; `slot` is the slot it was read at. */
  readBook(symbol: string, traderId: number, minSlot: number): Promise<{ orders: OurOrder[]; midTicks: number | null; slot: number }>;
  /** The settled position, read at `minSlot` or later, and the slot it was read at. */
  readPosition(symbol: string, minSlot: number): Promise<{ positionLots: number; collateralUsd: number; slot: number }>;
  /** Asks for a book check soon (main runs one about 2 s later; repeated asks collapse into one). */
  requestCheck(): void;
  /** Something the operator must see: shown in red on the page until dismissed. */
  alert?(kind: "close-failed" | "close-unconfirmed" | "stop-triggered", message: string): void;
  /** A book check found `n` fills the stream had not reported since the last look at `sinceMs`. */
  missedFills?(n: number, sinceMs: number): void;
  /** Anything the page shows changed: the grid, the log or the view. */
  changed?(): void;
  save(s: GridState | null): void;
  load(): GridState | null;
  log(line: { t: number; msg: string }): void;
  sleep(ms: number): Promise<void>;
}

/** `positionAfterLots`: our position in the market once this fill settled, when the event carries it. */
export type EngineFill = Fill & { slot: number; positionAfterLots?: number };
export type CloseResult = { lots: number; side: Side; signature: string } | { nothing: string } | { error: string; mayLand?: boolean };
const KEEP_LOG = 200;
const KEEP_FILLS = 500;
const RECHECK_MS = 2_000;
const PLACE_PER_TX = 4;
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
  private lines: { t: number; msg: string }[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  /** Slot of the last settled position read: fills at or before it are already in that position. */
  private checkedSlot = 0;
  /** Slot of our last confirmed place or cancel: a book read older than it can't show that order. */
  private txSlot = 0;
  /** When the grid's state was last known to match the chain: its start, or the last book check. */
  private lastLookAt = 0;
  private view: { midTicks: number | null; positionLots: number | null; collateralUsd: number | null; at: number | null } = { midTicks: null, positionLots: null, collateralUsd: null, at: null };
  /** The last trade on the grid's market, in ticks: the price P&L is marked at between book checks. */
  private lastTicks: number | null = null;
  /** Counter-order sends still confirming. */
  private pending = new Set<Promise<void>>();
  /** A stop price was reached and its stop is queued or running. */
  private stopping = false;

  constructor(private readonly deps: EngineDeps) {}

  state() {
    return { grid: this.grid, fills: [...this.lines], view: { ...this.view }, pnl: this.grid ? gridPnl(this.grid, this.lastTicks ?? this.view.midTicks) : null };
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

  private addFills(records: FillRecord[]) {
    if (this.grid && records.length) this.grid = { ...this.grid, fills: [...(this.grid.fills ?? []), ...records].slice(-KEEP_FILLS) };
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
      if (!f || f.lots <= 0 || !g || g.config.symbol !== symbol) return;
      const avgTicks = f.quoteUsd / (f.lots / 10 ** g.market.baseLotsDecimals) / usdPerTick(g.market);
      const own = Math.min(f.lots, Math.abs(gridPnl(g, null).positionLots));
      const share = own / f.lots;
      const fee = f.feeUsd !== undefined ? { usd: f.feeUsd * share } : { rate: g.market.takerFee };
      this.grid = { ...withFill(g, f.side, avgTicks, own, fee), closed: true };
      this.addFills([{ t: this.deps.now(), side: f.side, priceTicks: Math.round(avgTicks * 1e6) / 1e6, lots: f.lots, counter: null, via: "close", sig: signature }]);
      this.save();
    } catch (e) {
      this.log(`could not read the close's fill price: ${msg(e)}`);
    }
  }

  private log(msg: string) {
    const line = { t: this.deps.now(), msg };
    this.lines = [...this.lines, line].slice(-KEEP_LOG);
    this.deps.log(line);
    this.deps.changed?.();
  }

  private save() {
    this.deps.save(this.grid);
    this.deps.changed?.();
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
      this.log(`HALT: ${halt.reason}. Cancelling all orders; the position is left as it is.`);
      try {
        await this.cancelAll(this.grid.config.symbol);
      } catch (e) {
        this.log(`cancel all failed: ${msg(e)}. Orders may still rest: press "Cancel all orders" on the page.`);
      }
      this.save();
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
      } else if (chunk.length > 1) {
        // one bad order fails its whole transaction: send each alone so the good ones still land
        for (const a of chunk) await send([a]);
      } else {
        const a = chunk[0]!;
        this.log(`place ${a.side} ${this.lotsText(a.lots)} @ ${this.price(a.priceTicks)} failed: ${r.error} (a book check retries it shortly)`);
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
      .then(() => undefined, (e) => this.log(`counter order failed: ${msg(e)}`))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  private async cancelAll(symbol: string) {
    this.txSlot = Math.max(this.txSlot, await this.deps.cancelAll(symbol));
  }

  start(cfg: GridConfig): Promise<{ ok: true } | { error: string }> {
    return this.run(async () => {
      if (this.grid?.status === "running") return { error: "a grid is already running; stop it first" };
      await this.settle();
      const market = await this.deps.market(cfg.symbol);
      const mark = await this.deps.mark(cfg.symbol);
      const built = buildGrid(cfg, market, mark, this.deps.now());
      if ("error" in built) return built;
      // clear anything left on the market (an earlier grid whose cancel failed), then measure from today's position
      await this.cancelAll(cfg.symbol);
      const base = await this.deps.readPosition(cfg.symbol, this.txSlot);
      const g = { ...built, basePositionLots: base.positionLots };
      const risk = startRisk(g, base.collateralUsd);
      if ("error" in risk) return risk;
      if (base.positionLots !== 0) this.log(`existing position of ${this.lotsTextFor(market, base.positionLots)} is the grid's starting point`);
      this.grid = g;
      this.lastTicks = null;
      this.stopping = false;
      this.checkedSlot = 0;
      this.lastLookAt = this.deps.now();
      this.save();
      this.log(`start ${cfg.symbol} ${cfg.lower}–${cfg.upper}, ${cfg.levels} levels, ${this.lotsText(g.sizeLots)} per order, mark ${mark}`);
      const signature = await this.execute(initialActions(g));
      const traderId = signature ? await this.deps.resolveTraderId(cfg.symbol, signature) : null;
      if (traderId === null) {
        await this.cancelAll(cfg.symbol).catch((e) => this.log(`cancel all failed: ${msg(e)}`));
        this.grid = { ...g, status: "halted", haltKind: "startup", haltReason: "could not find our orders on the book after placing them (trader id unknown)" };
        this.log(`HALT: ${this.grid.haltReason}`);
        this.save();
        return { error: this.grid.haltReason! };
      }
      this.grid = { ...this.grid, traderId };
      this.save();
      this.log(`orders placed; trader id ${traderId}`);
      return { ok: true };
    });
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
    await this.cancelAll(g.config.symbol);
    if (g.status === "running") await this.guard("the last position read", () => this.bookLastFills(g));
    this.grid = { ...this.grid!, status: "stopped", stoppedBy: by };
    this.save();
    if (!opts.close) {
      this.log("stopped: all orders cancelled, position left as it is");
      return { ok: true as const };
    }
    this.log("stopped: all orders cancelled; closing the position at market");
    const whole = g.haltKind === "position";
    return { ok: true as const, closed: await this.close(g.config.symbol, whole ? null : g.basePositionLots) };
  }

  /**
   * With the orders cancelled, the position says exactly which levels filled. Fills that landed in the
   * moment of the stop (seen by neither the stream nor a check) are recorded here, so the grid's last
   * state and its P&L match what a close will sell or buy back. A position the grid can't explain is left
   * alone: the stop goes ahead either way.
   */
  private async bookLastFills(g: GridState) {
    const pos = await this.deps.readPosition(g.config.symbol, this.txSlot);
    this.view = { ...this.view, positionLots: pos.positionLots, collateralUsd: pos.collateralUsd, at: this.deps.now() };
    const cur = this.grid!;
    const partial = Object.values(cur.resting).some((r) => r.remainingLots !== cur.sizeLots);
    const e = cur.e0 - (pos.positionLots - (cur.basePositionLots ?? 0)) / cur.sizeLots;
    if (partial || !Number.isInteger(e) || e < 0 || e >= cur.levelTicks.length || e === cur.e) return;
    const m = missedFills(cur, { ...cur, e }, this.deps.now());
    this.grid = { ...cur, e, roundTrips: cur.roundTrips + m.roundTrips, spreadUsd: cur.spreadUsd + m.spreadUsd, cashUsd: (cur.cashUsd ?? 0) + m.cashUsd, feesUsd: (cur.feesUsd ?? 0) + m.feesUsd };
    this.addFills(m.records.map((r) => ({ ...r, since: this.lastLookAt })));
    this.log(`stop: ${m.records.length} fill${m.records.length > 1 ? "s" : ""} landed as the grid stopped, grid moved from level ${cur.e} to ${e}`);
  }

  /**
   * A trade on `symbol` at `priceTicks` (every trade the stream sees). Marks the P&L, and when the price
   * reaches one of the grid's stop prices, stops the grid and closes its position at market.
   */
  onPrice(symbol: string, priceTicks: number) {
    const g = this.grid;
    if (!g || g.config.symbol !== symbol || !(priceTicks > 0)) return;
    this.lastTicks = priceTicks;
    if (g.status !== "running" || this.stopping) return;
    const by = stopTrigger(g.config, priceTicks * usdPerTick(g.market));
    if (!by) return;
    this.stopping = true;
    void this.run(async () => {
      try {
        if (this.grid !== null && this.grid.status === "running") {
          const at = this.price(priceTicks);
          this.log(`STOP PRICE reached: ${symbol} traded at ${at}, ${by === "stop-below" ? "at or below" : "at or above"} the stop. Stopping the grid and closing its position.`);
          const r = await this.stopNow({ close: true }, by);
          const c = r.closed;
          const outcome = !c ? "" : "error" in c ? ` The close FAILED (${c.error}): the position is still open.` : "nothing" in c ? " There was no position to close." : ` Closed ${this.lotsText(c.lots)} at market.`;
          this.deps.alert?.("stop-triggered", `Stop price reached: ${symbol} traded at ${at}. The grid was stopped and its orders cancelled.${outcome}`);
        }
      } catch (e) {
        this.log(`stop at the stop price failed: ${msg(e)}. The grid may still be running: press Stop.`);
        this.deps.alert?.("stop-triggered", `Stop price reached on ${symbol}, but stopping failed: ${msg(e)}. Press Stop.`);
      } finally {
        this.stopping = false;
      }
    });
  }

  /** Flattens the whole position on `symbol` (the CEX Positions-tab close). Refused while a grid runs there. */
  closePosition(symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }> {
    return this.run(async () => {
      if (this.grid?.status === "running" && this.grid.config.symbol === symbol) return { status: 409 as const, error: "stop the grid first: it is running on this market" };
      await this.settle();
      const pos = await this.deps.readPosition(symbol, this.txSlot);
      if (pos.positionLots === 0) return { status: 400 as const, error: "no position" };
      await this.cancelAll(symbol);
      return this.close(symbol, null);
    });
  }

  /**
   * One reduce-only market order. `base` = the position held before the grid (close only the grid's part),
   * or null to close the whole position. Reads the settled position first so the size is exact.
   */
  private async close(symbol: string, base: number | null): Promise<CloseResult> {
    try {
      const pos = (await this.deps.readPosition(symbol, this.txSlot)).positionLots;
      const plan = closePlan(pos, base);
      if ("nothing" in plan) return plan;
      const { side, lots } = plan;
      const r = await this.deps.closeMarket(symbol, side, lots);
      if (!r.ok) {
        if (r.mayLand) {
          this.log(`close sent but unconfirmed: ${r.error}. It may still land: check the position before retrying.`);
          this.deps.alert?.("close-unconfirmed", `Close of ${this.lotsText(lots)} ${symbol} sent but not confirmed (${r.error}). It may still land: check the position before retrying.`);
          return { error: r.error, mayLand: true };
        }
        this.log(`close failed: ${r.error}. The position is unchanged.`);
        this.deps.alert?.("close-failed", `Close of ${this.lotsText(lots)} ${symbol} failed: ${r.error}. The position is still open.`);
        return { error: r.error };
      }
      this.txSlot = Math.max(this.txSlot, r.slot);
      this.view = { ...this.view, positionLots: pos + (side === "buy" ? lots : -lots), at: this.deps.now() };
      this.log(`close: ${side} ${this.lotsText(lots)} @ market (reduce-only) → ${r.signature}`);
      await this.recordClose(symbol, r.signature);
      return { lots, side, signature: r.signature };
    } catch (e) {
      this.log(`close failed: ${msg(e)}. The position is unchanged.`);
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
      this.log(`${what} failed: ${msg(e)}`);
    }
  }

  private async applyStreamFill(f: EngineFill) {
    {
      if (!this.grid || this.grid.status !== "running") return;
      if (f.slot <= this.checkedSlot) return; // the last book check already counted it
      const before = this.grid.e;
      const s0 = this.grid;
      const r = applyFill(s0, f);
      const placed = r.actions.find((a): a is PlaceAction => a.kind === "place");
      const record = { t: this.deps.now(), side: f.side, priceTicks: f.priceTicks, lots: f.lots, counter: placed ? { side: placed.side, priceTicks: placed.priceTicks } : null, sig: f.seq.split(":")[0]! };
      this.grid = r.state === this.grid ? r.state : { ...r.state, fills: [...(r.state.fills ?? []), record].slice(-KEEP_FILLS) };
      if (f.positionAfterLots !== undefined) {
        // the event says where the position stands: show it without a read, and check now if the grid can't explain it
        this.view = { ...this.view, positionLots: f.positionAfterLots, at: this.deps.now() };
        if (r.state !== s0 && f.positionAfterLots !== expectedPosition(r.state)) {
          this.log(`fill: position ${this.lotsText(f.positionAfterLots)} is not what the grid expects; checking the book now`);
          this.deps.requestCheck();
        }
      }
      this.save();
      if (r.state.e === before && !r.actions.length) {
        this.log(`partial fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}`);
        return;
      }
      const counter = r.actions.find((a): a is PlaceAction => a.kind === "place");
      this.log(`fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}${counter ? ` → ${counter.side} @ ${this.price(counter.priceTicks)}` : ""}`);
      // sent without waiting for it to confirm: the next fill's counter order must not queue behind this one
      this.fire(r.actions);
    }
  }

  private async readAndReconcile(g: GridState) {
    // the book no older than our last order; the position no older than the book: a fill between the
    // two reads can only make the check halt (and re-read), never double an order
    const book = await this.deps.readBook(g.config.symbol, g.traderId!, this.txSlot);
    const pos = await this.deps.readPosition(g.config.symbol, book.slot);
    this.view = { midTicks: book.midTicks, positionLots: pos.positionLots, collateralUsd: pos.collateralUsd, at: this.deps.now() };
    return { r: reconcile(g, book.orders, pos.positionLots), slot: pos.slot };
  }

  /** Never rejects: a failed read is logged and the next check tries again. */
  check(): Promise<void> {
    return this.run(() => this.guard("book check", () => this.reconcileNow()));
  }

  private async reconcileNow() {
    {
      const g = this.grid;
      if (!g || g.status !== "running" || g.traderId === null) return;
      await this.settle();
      let { r, slot } = await this.readAndReconcile(g);
      if (r.actions.some((a) => a.kind === "halt")) {
        // two reads at different slots can disagree for a moment: confirm before stopping
        await this.deps.sleep(RECHECK_MS);
        ({ r, slot } = await this.readAndReconcile(g));
      }
      this.checkedSlot = Math.max(this.checkedSlot, slot);
      this.grid = r.state;
      const since = this.lastLookAt;
      this.lastLookAt = this.deps.now();
      if (r.state.e !== g.e) {
        const m = missedFills(g, r.state, this.deps.now());
        this.deps.missedFills?.(m.records.length, since);
        this.grid = { ...this.grid, roundTrips: this.grid.roundTrips + m.roundTrips, spreadUsd: this.grid.spreadUsd + m.spreadUsd, cashUsd: (this.grid.cashUsd ?? 0) + m.cashUsd, feesUsd: (this.grid.feesUsd ?? 0) + m.feesUsd };
        this.addFills(m.records.map((r) => ({ ...r, since })));
        this.log(`book check: fills the stream missed, grid moved from level ${g.e} to ${r.state.e}`);
      }
      this.save();
      const places = r.actions.filter((a) => a.kind === "place").length;
      if (places && !r.actions.some((a) => a.kind === "halt")) this.log(`book check: placing ${places} missing order${places > 1 ? "s" : ""}`);
      await this.execute(r.actions);
      this.refreshFunding();
      // a stop price the stream never showed a trade at (the stream was down): the book's mid reached it
      if (this.view.midTicks !== null && this.grid?.status === "running") this.onPrice(g.config.symbol, this.view.midTicks);
    }
  }

  /** Reads the market's funding since the grid started, off the queue (Phoenix's API, not the RPC). */
  private refreshFunding() {
    const g = this.grid;
    if (!g || !this.deps.funding) return;
    void this.deps.funding(g.config.symbol, g.startedAt).then(
      (usd) => {
        if (usd === null || !this.grid || this.grid.startedAt !== g.startedAt || this.grid.fundingUsd === usd) return;
        this.grid = { ...this.grid, fundingUsd: usd };
        this.save();
      },
      () => undefined,
    );
  }

  /** On process start: pick up a saved grid and check it against the chain. Never rejects. */
  async resume(): Promise<void> {
    await this.run(() =>
      this.guard("resume", async () => {
        const loaded = this.deps.load();
        // grids saved before fill records and halt kinds existed
        this.grid = loaded ? withPnlFields({ ...loaded, fills: loaded.fills ?? [], haltKind: loaded.haltKind ?? null, basePositionLots: loaded.basePositionLots ?? 0 }) : null;
        const g = this.grid;
        if (g?.status !== "running") return;
        if (g.traderId === null) {
          // the process stopped during Start: its orders were never tracked
          this.grid = { ...g, status: "halted", haltKind: "startup", haltReason: "the process stopped while the grid was starting; its orders were cancelled" };
          this.save();
          this.log(`HALT: ${this.grid.haltReason}`);
          await this.cancelAll(g.config.symbol);
          return;
        }
        this.log(`resumed ${g.config.symbol} grid at level ${g.e}`);
      }),
    );
    await this.check();
  }

  private lotsTextFor(m: { baseLotsDecimals: number }, lots: number) {
    return String(lots / 10 ** m.baseLotsDecimals);
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
