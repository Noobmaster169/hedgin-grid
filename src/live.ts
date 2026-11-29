import type { MarketTrade, StreamStatus } from "./stream.js";

/**
 * A market trade as the page shows it. `blockTime` = when its block landed (ms), null until the block's meta
 * arrives (usually well under a second after the trade); `t` = when the stream delivered it.
 */
export interface LiveTrade { signature: string; t: number; blockTime: number | null; takerSide: "buy" | "sell"; lots: number; priceTicks: number; ours: boolean }
/**
 * What the page gets besides the grids' state. `stream`: "off" while no grid runs. `trades`: each market's
 * latest trades, by symbol, newest first.
 */
export interface LiveState { stream: StreamStatus | "off"; streamSince: number; trades: Record<string, LiveTrade[]>; rpcProjected30dUsd: number | null }

const PUSH_AFTER_MS = 150;

/** JSON with bigints as strings: what the server sends. */
export const jsonSafe = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
/** Block times kept for slots whose trades may still arrive (about 4 minutes of slots). */
const KEEP_SLOTS = 600;

/**
 * Fans the bot's state out to every open page. A burst of changes (a fill places a counter order, logs and
 * saves) becomes one push of the full state. Also keeps the stream's latest trades of each market.
 */
export class LiveHub {
  private subs = new Set<(json: string) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private blockTimes = new Map<number, number>();
  private slotOf = new Map<string, number>();
  private state: Omit<LiveState, "trades"> = { stream: "off", streamSince: 0, rpcProjected30dUsd: null };
  /** Each market's latest trades, newest first (capped per market). */
  private trades: Record<string, LiveTrade[]> = {};

  constructor(private readonly opts: { snapshot(): unknown; now(): number; keepTrades?: number; log?(msg: string): void }) {}

  /** `push` gets the state as JSON, serialised once per change for every subscriber. */
  subscribe(push: (json: string) => void): () => void {
    this.subs.add(push);
    return () => void this.subs.delete(push);
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.subs.size) return;
      let json: string;
      try {
        json = jsonSafe(this.opts.snapshot());
      } catch (e) {
        (this.opts.log ?? console.error)(`the state push could not be built: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      for (const push of this.subs) {
        try {
          push(json);
        } catch (e) {
          (this.opts.log ?? console.error)(`a state push failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }, PUSH_AFTER_MS);
  }

  /** The live state; the caller gets its own copy of the trades. */
  live(): LiveState {
    return { ...this.state, trades: Object.fromEntries(Object.entries(this.trades).map(([s, list]) => [s, [...list]])) };
  }

  addTrades(symbol: string, trades: MarketTrade[]) {
    const t = this.opts.now();
    for (const x of trades) this.slotOf.set(x.signature, x.slot);
    const fresh = trades.map((x) => ({ signature: x.signature, t, blockTime: this.blockTimes.get(x.slot) ?? null, takerSide: x.takerSide, lots: x.lots, priceTicks: x.priceTicks, ours: x.ours })).reverse();
    this.trades = { ...this.trades, [symbol]: [...fresh, ...(this.trades[symbol] ?? [])].slice(0, this.opts.keepTrades ?? 100) };
    const live = new Set(Object.values(this.trades).flatMap((list) => list.map((x) => x.signature)));
    for (const sig of this.slotOf.keys()) if (!live.has(sig)) this.slotOf.delete(sig);
    this.changed();
  }

  /** A block's time: stamps the trades already waiting for it, and any that arrive later. */
  setBlockTime(slot: number, ms: number) {
    this.blockTimes.set(slot, ms);
    if (this.blockTimes.size > KEEP_SLOTS) this.blockTimes.delete(this.blockTimes.keys().next().value!);
    const waiting = (x: LiveTrade) => x.blockTime === null && this.slotOf.get(x.signature) === slot;
    let stamped = false;
    for (const [symbol, list] of Object.entries(this.trades)) {
      if (!list.some(waiting)) continue;
      this.trades = { ...this.trades, [symbol]: list.map((x) => (waiting(x) ? { ...x, blockTime: ms } : x)) };
      stamped = true;
    }
    if (stamped) this.changed();
  }

  setStream(stream: LiveState["stream"]) {
    if (stream === this.state.stream && this.state.streamSince) return;
    this.state = { ...this.state, stream, streamSince: this.opts.now() };
    this.changed();
  }

  setRpcProjected(usd: number) {
    this.state = { ...this.state, rpcProjected30dUsd: usd };
    this.changed();
  }
}
