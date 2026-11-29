import type { Engine } from "./engine.js";
import type { MarketTrade, StreamFill } from "./stream.js";

/** Runs `fn` once after `ms`; the returned function cancels it. */
export type SetTimer = (fn: () => void, ms: number) => () => void;
const realTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Everything one live market's grid gets from outside: the stream's fills and trades for that market, its
 * periodic book check, its early checks (a failed order, an unexplained position, an ambiguous transaction,
 * the market just added to the stream) and a check on every stream connect. It owns its two timers; `close`
 * clears both, and anything arriving after it is dropped. A throw from the engine or the hub is logged
 * against this market and goes no further (one market's trouble never reaches another's).
 */
export class MarketFeed {
  private closed = false;
  private cancelPeriodic: (() => void) | null = null;
  private cancelSoon: (() => void) | null = null;
  private readonly setTimer: SetTimer;

  constructor(
    private readonly o: {
      symbol: string;
      engine: Pick<Engine, "onFill" | "onPrice" | "check">;
      checkEveryMs: number;
      /** When the first periodic check runs after the feed is created; 0 = one full period (the phase is the same). */
      offsetMs: number;
      /** How long after the first early-check request the check runs (repeated requests collapse). Default 2 s. */
      soonMs?: number;
      setTimer?: SetTimer;
      onTrades(t: MarketTrade[]): void;
      log?(msg: string): void;
    },
  ) {
    this.setTimer = o.setTimer ?? realTimer;
    this.schedule(o.offsetMs > 0 ? o.offsetMs : o.checkEveryMs);
  }

  private schedule(ms: number) {
    this.cancelPeriodic = this.setTimer(() => {
      if (this.closed) return;
      this.schedule(this.o.checkEveryMs);
      this.check();
    }, ms);
  }

  private guard(what: string, fn: () => void) {
    try {
      fn();
    } catch (e) {
      (this.o.log ?? console.error)(`${this.o.symbol}: ${what} failed: ${msg(e)}`);
    }
  }

  private check() {
    this.guard("book check", () => void this.o.engine.check());
  }

  onFill(f: StreamFill): void {
    if (this.closed) return;
    this.guard("fill handling", () => void this.o.engine.onFill(f));
  }

  /** Every trade marks the grid's P&L and is checked against its stop prices; the batch goes to the page. */
  onTrades(t: MarketTrade[]): void {
    if (this.closed) return;
    this.guard("a trade's price", () => {
      for (const x of t) this.o.engine.onPrice(this.o.symbol, x.priceTicks);
    });
    this.guard("the trades list", () => this.o.onTrades(t));
  }

  /** The stream (re)connected: fills while it was down are found at once. */
  onConnect(): void {
    if (this.closed) return;
    this.check();
  }

  checkSoon(): void {
    if (this.closed || this.cancelSoon) return;
    this.cancelSoon = this.setTimer(() => {
      this.cancelSoon = null;
      if (!this.closed) this.check();
    }, this.o.soonMs ?? 2_000);
  }

  close(): void {
    this.closed = true;
    this.cancelPeriodic?.();
    this.cancelSoon?.();
    this.cancelPeriodic = null;
    this.cancelSoon = null;
  }
}
