import { AccountReader } from "../src/account.js";
import type { TxOutcome } from "../src/chain/send.js";
import { type TxLog, type TxTag, placeResult, recordedSend, txLogOf } from "../src/ctx.js";
import type { OurOrder, PlaceAction } from "../src/grid.js";
import { LiveHub } from "../src/live.js";
import { type ChainDeps, GridManager } from "../src/manager.js";
import type { ManagerOptions } from "../src/managed.js";
import type { PerpMarket } from "../src/phoenix/types.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import type { Store } from "../src/store/store.js";
import type { MarketSub, StreamFill } from "../src/stream.js";
import { MARKET, T } from "./fakeExchange.js";
import { notionalUsd } from "../src/grid.js";

/** Two markets (SOL, BTC) on one fake chain and one account, behind a GridManager: the manager's and the restart tests' harness. */
const market = (symbol: string, assetId: number): PerpMarket => ({
  symbol, assetId, marketPubkey: `book${symbol}`, splinePubkey: null, active: true, isolatedOnly: false, openInterestCapBase: 1e9, assetClass: "crypto", name: symbol, logoUri: null,
  tickSize: MARKET.tickSize, baseLotsDecimals: MARKET.baseLotsDecimals, makerFee: 0, takerFee: 0, maxLeverage: MARKET.maxLeverage!, maintenanceFraction: MARKET.maintenanceFraction!, tierMaxLots: 1_000_000,
});
export const SOL = market("SOL", 1);
export const BTC = market("BTC", 2);
export const ETH = market("ETH", 3);
/** Lets every queued promise and zero-delay step run. */
export const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** One fake chain: a shared slot clock and one account, a book and a position per market. */
export function fakeChain() {
  let slot = 100;
  /**
   * `position` (lots) and `virtualQuote` (USD) as Phoenix keeps them; `price`: the market's price (ticks), the book's
   * mid and where closes and strangers' trades land.
   */
  const m = (mk: PerpMarket) => ({ market: mk, book: [] as OurOrder[], position: 0, virtualQuote: 0, price: T(100), placed: [] as PlaceAction[], cancels: 0, bookReads: 0, minSlots: [] as number[], logs: [] as string[] });
  /**
   * A trade of `lots` (signed: + buys) at `priceTicks`, booked as Phoenix does: opening or adding moves the virtual
   * quote by −lots × price; reducing realises P&L at the AVERAGE cost into the collateral and takes the reduced
   * share of the virtual quote off. So collateral + Σ (virtual quote + position × price) is unchanged by a trade at
   * the price.
   */
  const trade = (x: ReturnType<typeof m>, lots: number, priceTicks: number) => {
    const usd = (n: number) => notionalUsd(x.market, priceTicks, n);
    let rest = lots;
    if (x.position !== 0 && Math.sign(rest) !== Math.sign(x.position)) {
      const closed = Math.min(Math.abs(rest), Math.abs(x.position));
      const share = x.virtualQuote * (closed / Math.abs(x.position));
      c.collateral += share + Math.sign(x.position) * usd(closed);
      x.virtualQuote -= share;
      x.position += Math.sign(rest) * closed;
      rest -= Math.sign(rest) * closed;
    }
    if (rest !== 0) {
      x.virtualQuote -= Math.sign(rest) * usd(Math.abs(rest));
      x.position += rest;
    }
  };
  const c = {
    markets: { SOL: m(SOL), BTC: m(BTC), ETH: m(ETH) } as Record<string, ReturnType<typeof m>>,
    /** Part of every signature this chain makes. */
    id: Math.random().toString(36).slice(2, 8),
    collateral: 3000,
    /** The account reader's clock (ms). */
    now: 0,
    /** The engines' clock (ms): when a grid looked at its book, when the stream skipped a transaction. */
    engineNow: 1_700_000_000_000,
    accountReads: 0,
    /** Chain calls that throw, by market (failure isolation). */
    broken: new Set<string>(),
    /**
     * How a send ends: "ok" lands it; "sim" fails its simulation (never signed nor sent); an error sends it
     * and it does not land (`mayLand`: its status could not be read).
     */
    result: (_symbol: string, _kind: TxTag["kind"]): "ok" | "sim" | { error: string; mayLand?: boolean } => "ok",
    /** Every signature as its bytes go out, in order; `order` gets `wire:<sig>` too (a test may share it). */
    wire: [] as string[],
    order: [] as string[],
    /** Sends so far, by market and kind: their signatures' numbers. */
    sends: {} as Record<string, number>,
    slot: () => slot,
    /** A taker fills our order on `symbol` at `priceTicks` in full; returns the stream fill. */
    fill(symbol: string, priceTicks: number, seq: string): StreamFill {
      const x = c.markets[symbol]!;
      const i = x.book.findIndex((o) => o.priceTicks === priceTicks);
      if (i < 0) throw new Error(`no order of ours rests on ${symbol} at ${priceTicks} ticks`);
      const o = x.book.splice(i, 1)[0]!;
      trade(x, o.side === "buy" ? o.remainingLots : -o.remainingLots, o.priceTicks);
      slot += 1;
      return { seq, side: o.side, priceTicks, lots: o.remainingLots, slot, positionAfterLots: x.position };
    },
    /** Someone else's trade (or a liquidation) moves our position on `symbol` at the market's price, a second later. */
    move(symbol: string, lots: number) {
      const x = c.markets[symbol]!;
      trade(x, lots, x.price);
      slot += 1;
      c.now += 1_000;
    },
    readAccount: async (_minSlot: number) => {
      c.accountReads++;
      return { slot, collateralUsd: c.collateral, positions: new Map(Object.values(c.markets).filter((x) => x.position !== 0).map((x) => [x.market.assetId, { lots: x.position, virtualQuoteUsd: x.virtualQuote }])) };
    },
    /** Phoenix's equity of the account at each market's `price`: collateral + Σ (virtual quote + position × price). */
    equity(): number {
      return Object.values(c.markets).reduce((e, x) => e + x.virtualQuote + notionalUsd(x.market, x.price, x.position), c.collateral);
    },
    /**
     * `marketOf`: the manager's resolver, called on every chain call as main's deps do. Every send goes
     * through `recordedSend` as main's does, tagged with `gridId()` (none before the grid has a row).
     */
    deps(symbol: string, resolve?: () => PerpMarket, gridId: () => number | null = () => null, txs: TxLog | null = null): ChainDeps {
      const x = c.markets[symbol]!;
      const marketOf = resolve ?? (() => x.market);
      /** One transaction: signed, recorded, sent; `land` is what it does on the chain when it lands. */
      const send = (kind: TxTag["kind"], levels: number[], fast: boolean, land: () => void): Promise<TxOutcome> => {
        const id = gridId();
        return recordedSend(
          async (onSigned) => {
            const r = c.result(symbol, kind);
            if (r === "sim") return { kind: "failed", error: "simulation failed (custom 6001)" };
            const key = `${kind}${symbol}`;
            const n = (c.sends[key] = (c.sends[key] ?? 0) + 1);
            // unique across chains: tests on one database share the order_tx table
            const signature = `${kind === "place" ? "sig" : kind}${symbol}${n}.${c.id}`;
            await onSigned?.({ signature, computeUnits: 200_000, microLamports: 1_000, fast });
            c.wire.push(signature);
            c.order.push(`wire:${signature}`);
            if (r !== "ok") return { kind: "failed", signature, ...r };
            land();
            slot += 1;
            return { kind: "confirmed", signature, slot };
          },
          id === null ? null : { gridId: id, kind, levels },
          txs,
          Date.now,
        );
      };
      const own = (s: string) => {
        if (s !== symbol) throw new Error(`${symbol}'s deps called for ${s}`);
        if (marketOf().symbol !== symbol) throw new Error(`${symbol}'s deps resolved ${marketOf().symbol}`);
        if (c.broken.has(symbol)) throw new Error(`${symbol} chain is broken`);
      };
      return {
        now: () => c.engineNow,
        market: async (s) => (own(s), x.market),
        mark: async () => 100.3,
        place: async (actions, opts) => {
          own(symbol);
          const out = await send("place", actions.map((a) => a.level), opts?.fast === true, () => {
            for (const a of actions) {
              x.placed.push(a);
              x.book.push({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots });
            }
          });
          return placeResult(out);
        },
        resolveTraderId: async () => 7,
        cancelAll: async (s) => {
          own(s);
          const out = await send("cancel", [], false, () => {
            x.cancels++;
            x.book = [];
          });
          if (out.kind !== "confirmed") throw new Error(`cancel all failed: ${out.kind === "failed" ? out.error : out.kind}`);
          return out.slot;
        },
        closeMarket: async (s, side, lots) => {
          own(s);
          const out = await send("close", [], false, () => trade(x, side === "buy" ? lots : -lots, x.price));
          if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot };
          return { ok: false, error: out.kind === "failed" ? out.error : "dry run", mayLand: out.kind === "failed" && out.mayLand === true };
        },
        openMarket: async (s, side, lots) => {
          own(s);
          const out = await send("open", [], false, () => trade(x, side === "buy" ? lots : -lots, x.price));
          if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot, limitTicks: x.price + 3 };
          return { ok: false, error: out.kind === "failed" ? out.error : "dry run", mayLand: out.kind === "failed" && out.mayLand === true };
        },
        takerFill: async () => null,
        readBook: async (s, _id, minSlot) => (own(s), x.bookReads++, x.minSlots.push(minSlot), { orders: x.book.map((o) => ({ ...o })), midTicks: x.price, top: { bidTicks: x.price - 1, askTicks: x.price + 1 }, slot }),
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

export async function setup(o: { chain?: ReturnType<typeof fakeChain>; store?: Store; maxGrids?: number; accountId?: number; markets?: () => PerpMarket[]; writes?: { push(what: string, write: () => Promise<void>): void }; extra?: Partial<ManagerOptions> } = {}) {
  const chain = o.chain ?? fakeChain();
  const store = o.store ?? new MemoryStore();
  await store.upsertMarkets([SOL, BTC, ETH], 0);
  const accountId = o.accountId ?? (await store.ensureAccount({ vault: "v", trader: "t", signer: "s" }));
  const stream = fakeStream();
  const timers = manualTimers();
  const hub = new LiveHub({ snapshot: () => ({}), now: () => 0 });
  const alerts: string[] = [];
  const account = new AccountReader(chain.readAccount, () => chain.now);
  /** Every line the manager printed. */
  const printed: string[] = [];
  const writes = o.writes ?? { push: (_what: string, write: () => Promise<void>) => void write().catch(() => undefined) };
  const mgr = new GridManager({
    store,
    accountId,
    markets: o.markets ?? (() => [SOL, BTC]),
    maxGrids: o.maxGrids ?? 5,
    engineDeps: (symbol, id, market) => chain.deps(symbol, market, id, txLogOf(() => store, writes)),
    stream,
    account,
    hub,
    bookCheckMs: 300_000,
    alerts: { raise: async (kind, message) => void alerts.push(`${kind}: ${message}`) },
    writes,
    setTimer: timers.setTimer,
    print: (line) => {
      printed.push(line);
      for (const x of Object.values(chain.markets)) if (line.includes(` ${x.market.symbol} `)) x.logs.push(line);
    },
    ...o.extra,
  });
  return { chain, store, accountId, stream, timers, hub, alerts, account, mgr, printed };
}

