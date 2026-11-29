import type { AccountSnapshot } from "./account.js";
import type { Engine } from "./engine.js";
import { MarketFeed } from "./feed.js";
import { type Grid, type ManagerOptions, OCCUPYING, stateOf } from "./managed.js";
import type { PerpMarket } from "./phoenix/types.js";
import type { MarketTrade } from "./stream.js";
import { AccountWatch, type Watched } from "./watch.js";

/** How the manager's grids meet its account watch (`watch.ts`): what it sees of them and what of theirs it hears. */

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The manager's starting, running and halted grids as the watch sees them, each with its market's position in
 * `account` (none before the first read; a market not in it holds none). A failed resume has no price.
 */
export function watched(grids: Grid[], account: AccountSnapshot | null, markets: PerpMarket[]): Watched[] {
  return grids.flatMap((g) => {
    const s = stateOf(g);
    if (!s || !OCCUPYING.includes(s.status)) return [];
    const m = markets.find((x) => x.symbol === g.symbol) ?? g.market;
    const position = account && m ? (account.positions.get(m.assetId) ?? { lots: 0, virtualQuoteUsd: 0 }) : null;
    return [{ key: g, id: g.id, symbol: g.symbol, g: s, priceTicks: g.failed ? null : g.engine.state().markTicks, position }];
  });
}

/**
 * What a grid's feed drives: its engine, the watch told of each trade's price (after the engine had it) and of
 * each finished book check (a P&L snapshot of a running grid). The watch's part never throws into the feed.
 */
export function watchedEngine(w: AccountWatch, g: Grid): Pick<Engine, "onFill" | "onPrice" | "check"> {
  const e = g.engine;
  return {
    onFill: (f) => e.onFill(f),
    onPrice: (symbol, priceTicks) => {
      e.onPrice(symbol, priceTicks);
      w.priced(g, e.current(), priceTicks);
    },
    check: () =>
      w.during(g, e.check()).then(() => {
        const s = e.current();
        if (s?.status === "running") w.snapshot(g.id, s, w.markOf(g));
      }),
  };
}

/**
 * Trades on a halted grid's market: each one prices the grid (its engine records the price and, the grid not
 * running, acts on nothing) and the watch; then `toPage`. A throw is logged and goes no further.
 */
export function haltedTrades(w: AccountWatch, g: Grid, trades: MarketTrade[], log: (message: string) => void, toPage: () => void): void {
  try {
    for (const t of trades) {
      g.engine.onPrice(g.symbol, t.priceTicks);
      w.priced(g, g.engine.current(), t.priceTicks);
    }
    toPage();
  } catch (e) {
    log(`a trade's price on the halted grid failed: ${msg(e)}`);
  }
}

/** The manager's watch over `grids()`: its guard runs after every good account read (a grid's or the periodic one). */
export function accountWatch(o: ManagerOptions, grids: () => Grid[], print: (line: string) => void): AccountWatch {
  const w = new AccountWatch({
    ...o,
    grids: () => watched(grids(), o.account.last(), o.markets()),
    collateral: () => o.account.last()?.collateralUsd ?? null,
    symbols: () => o.markets().map((m) => m.symbol),
    changed: () => o.hub.changed(),
    print,
  });
  o.account.onRead((a) => w.run(a.collateralUsd));
  return w;
}

/**
 * A starting or running grid's market feed: its engine as `watchedEngine` gives it, its periodic check first at
 * `offsetMs`, its trades to the page.
 */
export function feedFor(w: AccountWatch, o: ManagerOptions, g: Grid, offsetMs: number, log: (message: string) => void): MarketFeed {
  return new MarketFeed({
    symbol: g.symbol,
    engine: watchedEngine(w, g),
    checkEveryMs: o.bookCheckMs,
    offsetMs,
    soonMs: o.soonMs,
    setTimer: o.setTimer,
    onTrades: (t) => o.hub.addTrades(g.symbol, t),
    log,
  });
}
