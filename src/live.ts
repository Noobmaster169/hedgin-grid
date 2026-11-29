import type { MarketTrade, StreamStatus } from "./stream.js";

/**
 * A market trade as the page shows it. `blockTime` = when its block landed (ms), null until the block's meta
 * arrives (usually well under a second after the trade); `t` = when the stream delivered it.
 */
export interface LiveTrade { signature: string; t: number; blockTime: number | null; takerSide: "buy" | "sell"; lots: number; priceTicks: number; ours: boolean }
/** What the page gets besides the engine's state. `stream`: "off" while no grid runs. */
export interface LiveState { stream: StreamStatus | "off"; streamSince: number; trades: LiveTrade[]; tradesSymbol: string; rpcProjected30dUsd: number | null }

const PUSH_AFTER_MS = 150;
/** Block times kept for slots whose trades may still arrive (about 4 minutes of slots). */
const KEEP_SLOTS = 600;

/**
 * Fans the bot's state out to every open page. A burst of changes (a fill places a counter order, logs and
 * saves) becomes one push of the full state. Also keeps the stream's latest trades for the running market.
 */
export class LiveHub {
  private subs = new Set<(state: unknown) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private blockTimes = new Map<number, number>();
  private slotOf = new Map<string, number>();
  private state: LiveState = { stream: "off", streamSince: 0, trades: [], tradesSymbol: "", rpcProjected30dUsd: null };

  constructor(private readonly opts: { snapshot(): unknown; now(): number; keepTrades?: number }) {}

  subscribe(push: (state: unknown) => void): () => void {
    this.subs.add(push);
    return () => void this.subs.delete(push);
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.subs.size) return;
      const s = this.opts.snapshot();
      for (const push of this.subs) push(s);
    }, PUSH_AFTER_MS);
  }

  live(): LiveState {
    return this.state;
  }

  addTrades(symbol: string, trades: MarketTrade[]) {
    const t = this.opts.now();
    for (const x of trades) this.slotOf.set(x.signature, x.slot);
    const fresh = trades.map((x) => ({ signature: x.signature, t, blockTime: this.blockTimes.get(x.slot) ?? null, takerSide: x.takerSide, lots: x.lots, priceTicks: x.priceTicks, ours: x.ours })).reverse();
    const kept = this.state.tradesSymbol === symbol ? this.state.trades : [];
    this.state = { ...this.state, tradesSymbol: symbol, trades: [...fresh, ...kept].slice(0, this.opts.keepTrades ?? 100) };
    const live = new Set(this.state.trades.map((x) => x.signature));
    for (const sig of this.slotOf.keys()) if (!live.has(sig)) this.slotOf.delete(sig);
    this.changed();
  }

  /** A block's time: stamps the trades already waiting for it, and any that arrive later. */
  setBlockTime(slot: number, ms: number) {
    this.blockTimes.set(slot, ms);
    if (this.blockTimes.size > KEEP_SLOTS) this.blockTimes.delete(this.blockTimes.keys().next().value!);
    if (!this.state.trades.some((x) => x.blockTime === null && this.slotOf.get(x.signature) === slot)) return;
    this.state = { ...this.state, trades: this.state.trades.map((x) => (x.blockTime === null && this.slotOf.get(x.signature) === slot ? { ...x, blockTime: ms } : x)) };
    this.changed();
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

/** Runs `check` once, `delayMs` after the first of any number of requests. */
export class CheckScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly delayMs: number,
    private readonly check: () => void,
  ) {}

  request() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.check();
    }, this.delayMs);
  }
}
