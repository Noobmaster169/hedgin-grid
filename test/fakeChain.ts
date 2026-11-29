import { AccountReader } from "../src/account.js";
import type { OurOrder, PlaceAction } from "../src/grid.js";
import { LiveHub } from "../src/live.js";
import { type ChainDeps, GridManager } from "../src/manager.js";
import type { PerpMarket } from "../src/phoenix/types.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import type { Store } from "../src/store/store.js";
import type { MarketSub, StreamFill } from "../src/stream.js";
import { MARKET, T } from "./fakeExchange.js";

/** Two markets (SOL, BTC) on one fake chain and one account, behind a GridManager: the manager's and the restart tests' harness. */
const market = (symbol: string, assetId: number): PerpMarket => ({
  symbol, assetId, marketPubkey: `book${symbol}`, splinePubkey: null, active: true, isolatedOnly: false, openInterestCapBase: 1e9, assetClass: "crypto", name: symbol, logoUri: null,
  tickSize: MARKET.tickSize, baseLotsDecimals: MARKET.baseLotsDecimals, makerFee: 0, takerFee: 0, maxLeverage: MARKET.maxLeverage!, maintenanceFraction: MARKET.maintenanceFraction!, tierMaxLots: 1_000_000,
});
export const SOL = market("SOL", 1);
export const BTC = market("BTC", 2);
/** Lets every queued promise and zero-delay step run. */
export const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** One fake chain: a shared slot clock and one account, a book and a position per market. */
export function fakeChain() {
  let slot = 100;
  const m = (mk: PerpMarket) => ({ market: mk, book: [] as OurOrder[], position: 0, placed: [] as PlaceAction[], cancels: 0, bookReads: 0, logs: [] as string[] });
  const c = {
    markets: { SOL: m(SOL), BTC: m(BTC) } as Record<string, ReturnType<typeof m>>,
    collateral: 3000,
    /** The account reader's clock (ms). */
    now: 0,
    accountReads: 0,
    /** Chain calls that throw, by market (failure isolation). */
    broken: new Set<string>(),
    slot: () => slot,
    /** A taker fills our order on `symbol` at `priceTicks` in full; returns the stream fill. */
    fill(symbol: string, priceTicks: number, seq: string): StreamFill {
      const x = c.markets[symbol]!;
      const i = x.book.findIndex((o) => o.priceTicks === priceTicks);
      const o = x.book.splice(i, 1)[0]!;
      x.position += o.side === "buy" ? o.remainingLots : -o.remainingLots;
      slot += 1;
      return { seq, side: o.side, priceTicks, lots: o.remainingLots, slot, positionAfterLots: x.position };
    },
    /** Someone else's trade (or a liquidation) moves our position on `symbol`, a second later. */
    move(symbol: string, lots: number) {
      c.markets[symbol]!.position += lots;
      slot += 1;
      c.now += 1_000;
    },
    readAccount: async (_minSlot: number) => {
      c.accountReads++;
      return { slot, collateralUsd: c.collateral, positions: new Map(Object.values(c.markets).map((x) => [x.market.assetId, x.position])) };
    },
    /** `marketOf`: the manager's resolver, called on every chain call as main's deps do. */
    deps(symbol: string, resolve?: () => PerpMarket): ChainDeps {
      const x = c.markets[symbol]!;
      const marketOf = resolve ?? (() => x.market);
      const own = (s: string) => {
        if (s !== symbol) throw new Error(`${symbol}'s deps called for ${s}`);
        if (marketOf().symbol !== symbol) throw new Error(`${symbol}'s deps resolved ${marketOf().symbol}`);
        if (c.broken.has(symbol)) throw new Error(`${symbol} chain is broken`);
      };
      return {
        now: () => 1_700_000_000_000,
        market: async (s) => (own(s), x.market),
        mark: async () => 100.3,
        place: async (actions) => {
          own(symbol);
          for (const a of actions) {
            x.placed.push(a);
            x.book.push({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots });
          }
          slot += 1;
          return { ok: true, signature: `sig${symbol}${x.placed.length}`, slot };
        },
        resolveTraderId: async () => 7,
        cancelAll: async (s) => {
          own(s);
          x.cancels++;
          x.book = [];
          slot += 1;
          return slot;
        },
        closeMarket: async (s, side, lots) => {
          own(s);
          x.position += side === "buy" ? lots : -lots;
          slot += 1;
          return { ok: true, signature: `close${symbol}`, slot };
        },
        takerFill: async () => null,
        readBook: async (s) => (own(s), x.bookReads++, { orders: x.book.map((o) => ({ ...o })), midTicks: T(100), slot }),
        sleep: async () => undefined,
      };
    },
  };
  return c;
}

export function fakeStream() {
  const s = { sets: [] as string[][], current: [] as MarketSub[], setMarkets: (m: MarketSub[]) => void (s.current = m, s.sets.push(m.map((x) => x.symbol).sort())), close: () => undefined };
  return s;
}

/** Timers that run only when the test says so. */
export function manualTimers() {
  const t = { list: [] as { fn: () => void; ms: number; live: boolean }[] };
  const setTimer = (fn: () => void, ms: number) => {
    const e = { fn, ms, live: true };
    t.list.push(e);
    return () => void (e.live = false);
  };
  /** Runs every live timer of `ms`, once. */
  const fire = (ms: number) => {
    for (const e of t.list.filter((x) => x.live && x.ms === ms)) {
      e.live = false;
      e.fn();
    }
  };
  return { t, setTimer, fire, live: () => t.list.filter((x) => x.live) };
}

export async function setup(o: { chain?: ReturnType<typeof fakeChain>; store?: Store; maxGrids?: number; accountId?: number; markets?: () => PerpMarket[]; writes?: { push(what: string, write: () => Promise<void>): void } } = {}) {
  const chain = o.chain ?? fakeChain();
  const store = o.store ?? new MemoryStore();
  await store.upsertMarkets([SOL, BTC], 0);
  const accountId = o.accountId ?? (await store.ensureAccount({ vault: "v", trader: "t", signer: "s" }));
  const stream = fakeStream();
  const timers = manualTimers();
  const hub = new LiveHub({ snapshot: () => ({}), now: () => 0 });
  const alerts: string[] = [];
  const account = new AccountReader(chain.readAccount, () => chain.now);
  const mgr = new GridManager({
    store,
    accountId,
    markets: o.markets ?? (() => [SOL, BTC]),
    maxGrids: o.maxGrids ?? 5,
    engineDeps: (symbol, _id, market) => chain.deps(symbol, market),
    stream,
    account,
    hub,
    bookCheckMs: 300_000,
    alerts: { raise: async (kind, message) => void alerts.push(`${kind}: ${message}`) },
    writes: o.writes ?? { push: (_what, write) => void write().catch(() => undefined) },
    setTimer: timers.setTimer,
    print: (line) => {
      for (const x of Object.values(chain.markets)) if (line.includes(` ${x.market.symbol} `)) x.logs.push(line);
    },
  });
  return { chain, store, accountId, stream, timers, hub, alerts, account, mgr };
}

