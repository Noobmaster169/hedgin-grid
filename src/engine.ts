import type { PerpMarket } from "./copied/types.js";
import { type Action, type Fill, type GridConfig, type GridState, type OurOrder, type PlaceAction, applyFill, buildGrid, initialActions, reconcile, usdPerTick } from "./grid.js";

/** Everything the engine does to the outside world; main.ts wires the real ones. */
export interface EngineDeps {
  now(): number;
  market(symbol: string): Promise<PerpMarket>;
  mark(symbol: string): Promise<number>;
  place(a: PlaceAction): Promise<{ ok: true; signature: string } | { ok: false; error: string }>;
  /** Our trader's book id from one of our confirmed placements; null when it can't be found. */
  resolveTraderId(symbol: string, signature: string): Promise<number | null>;
  cancelAll(symbol: string): Promise<void>;
  readBook(symbol: string, traderId: number): Promise<{ orders: OurOrder[]; midTicks: number | null }>;
  /** The settled position and the slot it was read at. */
  readPosition(symbol: string): Promise<{ positionLots: number; collateralUsd: number; slot: number }>;
  save(s: GridState | null): void;
  load(): GridState | null;
  log(line: { t: number; msg: string }): void;
  sleep(ms: number): Promise<void>;
}

export type EngineFill = Fill & { slot: number };
const KEEP_LOG = 200;
const RECHECK_MS = 2_000;

/**
 * Owns the one grid. Every public method runs on a single queue, so a fill from the stream and a book
 * check never interleave. State is saved after every change.
 */
export class Engine {
  private grid: GridState | null = null;
  private lines: { t: number; msg: string }[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  /** Slot of the last settled position read: fills at or before it are already in that position. */
  private checkedSlot = 0;
  private view: { midTicks: number | null; positionLots: number | null; collateralUsd: number | null; at: number | null } = { midTicks: null, positionLots: null, collateralUsd: null, at: null };

  constructor(private readonly deps: EngineDeps) {}

  state() {
    return { grid: this.grid, fills: [...this.lines], view: { ...this.view } };
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private log(msg: string) {
    const line = { t: this.deps.now(), msg };
    this.lines = [...this.lines, line].slice(-KEEP_LOG);
    this.deps.log(line);
  }

  private save() {
    this.deps.save(this.grid);
  }

  private price(ticks: number) {
    return this.grid ? (ticks * usdPerTick(this.grid.market)).toFixed(4).replace(/\.?0+$/, "") : String(ticks);
  }

  private lotsText(lots: number) {
    return this.grid ? String(lots / 10 ** this.grid.market.baseLotsDecimals) : String(lots);
  }

  /** Runs the grid's actions in order. A failed place is only logged; the next book check repairs it. */
  private async execute(actions: Action[]): Promise<string | null> {
    let firstSignature: string | null = null;
    for (const a of actions) {
      if (!this.grid) return firstSignature;
      if (a.kind === "halt") {
        this.log(`HALT: ${a.reason}. Cancelling all orders; the position is left as it is.`);
        try {
          await this.deps.cancelAll(this.grid.config.symbol);
        } catch (e) {
          this.log(`cancel all failed: ${msg(e)}`);
        }
        this.save();
        return firstSignature;
      }
      let r: Awaited<ReturnType<EngineDeps["place"]>>;
      try {
        r = await this.deps.place(a);
      } catch (e) {
        r = { ok: false, error: msg(e) };
      }
      if (r.ok) firstSignature ??= r.signature;
      else this.log(`place ${a.side} ${this.lotsText(a.lots)} @ ${this.price(a.priceTicks)} failed: ${r.error} (the next book check retries)`);
    }
    return firstSignature;
  }

  start(cfg: GridConfig): Promise<{ ok: true } | { error: string }> {
    return this.run(async () => {
      if (this.grid?.status === "running") return { error: "a grid is already running; stop it first" };
      const market = await this.deps.market(cfg.symbol);
      const mark = await this.deps.mark(cfg.symbol);
      const g = buildGrid(cfg, market, mark, this.deps.now());
      if ("error" in g) return g;
      this.grid = g;
      this.checkedSlot = 0;
      this.save();
      this.log(`start ${cfg.symbol} ${cfg.lower}–${cfg.upper}, ${cfg.levels} levels, ${this.lotsText(g.sizeLots)} per order, mark ${mark}`);
      const signature = await this.execute(initialActions(g));
      const traderId = signature ? await this.deps.resolveTraderId(cfg.symbol, signature) : null;
      if (traderId === null) {
        await this.deps.cancelAll(cfg.symbol).catch(() => undefined);
        this.grid = { ...g, status: "halted", haltReason: "could not find our orders on the book after placing them (trader id unknown)" };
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

  stop(): Promise<void> {
    return this.run(async () => {
      if (!this.grid || this.grid.status !== "running") return;
      await this.deps.cancelAll(this.grid.config.symbol);
      this.grid = { ...this.grid, status: "stopped" };
      this.save();
      this.log("stopped: all orders cancelled, position left as it is");
    });
  }

  onFill(f: EngineFill): Promise<void> {
    return this.run(async () => {
      if (!this.grid || this.grid.status !== "running") return;
      if (f.slot <= this.checkedSlot) return; // the last book check already counted it
      const before = this.grid.e;
      const r = applyFill(this.grid, f);
      this.grid = r.state;
      this.save();
      if (r.state.e === before && !r.actions.length) {
        this.log(`partial fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}`);
        return;
      }
      const counter = r.actions.find((a): a is PlaceAction => a.kind === "place");
      this.log(`fill: ${f.side} ${this.lotsText(f.lots)} @ ${this.price(f.priceTicks)}${counter ? ` → ${counter.side} @ ${this.price(counter.priceTicks)}` : ""}`);
      await this.execute(r.actions);
    });
  }

  private async readAndReconcile(g: GridState) {
    const book = await this.deps.readBook(g.config.symbol, g.traderId!);
    // position after the book: a fill between the two reads can only make the check halt, never double an order
    const pos = await this.deps.readPosition(g.config.symbol);
    this.view = { midTicks: book.midTicks, positionLots: pos.positionLots, collateralUsd: pos.collateralUsd, at: this.deps.now() };
    return { r: reconcile(g, book.orders, pos.positionLots), slot: pos.slot };
  }

  check(): Promise<void> {
    return this.run(async () => {
      const g = this.grid;
      if (!g || g.status !== "running" || g.traderId === null) return;
      let { r, slot } = await this.readAndReconcile(g);
      if (r.actions.some((a) => a.kind === "halt")) {
        // two reads at different slots can disagree for a moment: confirm before stopping
        await this.deps.sleep(RECHECK_MS);
        ({ r, slot } = await this.readAndReconcile(g));
      }
      this.checkedSlot = Math.max(this.checkedSlot, slot);
      this.grid = r.state;
      if (r.state.e !== g.e) this.log(`book check: fills the stream missed, grid moved from level ${g.e} to ${r.state.e}`);
      this.save();
      const places = r.actions.filter((a) => a.kind === "place").length;
      if (places && !r.actions.some((a) => a.kind === "halt")) this.log(`book check: placing ${places} missing order${places > 1 ? "s" : ""}`);
      await this.execute(r.actions);
    });
  }

  /** On process start: pick up a saved grid and check it against the chain. */
  async resume(): Promise<void> {
    await this.run(async () => {
      this.grid = this.deps.load();
      if (this.grid?.status === "running") this.log(`resumed ${this.grid.config.symbol} grid at level ${this.grid.e}`);
    });
    await this.check();
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
