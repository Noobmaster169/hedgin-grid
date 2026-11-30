import type { AccountSnapshot } from "./account.js";
import type { Engine } from "./engine.js";
import { MarketFeed } from "./feed.js";
import { usdPerTick } from "./grid.js";
import { type Grid, type ManagerOptions, OCCUPYING, stateOf } from "./managed.js";
import type { OutsidePosition } from "./margin.js";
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
 * The positions of `account` on markets with no starting, running or halted grid among `grids` (a stopped grid
 * not yet dropped holds none): each with its market's params when `markets` knows it, priced at Phoenix's mark in
 * `marks` converted to the market's ticks as Start converts its mark. None before the first read.
 */
export function outsidePositions(grids: Grid[], account: AccountSnapshot | null, markets: PerpMarket[], marks: ReadonlyMap<string, number>): OutsidePosition[] {
  if (!account) return [];
  const held = new Set(
    grids.flatMap((g) => {
      const s = stateOf(g);
      const m = markets.find((x) => x.symbol === g.symbol) ?? g.market;
      return s && OCCUPYING.includes(s.status) && m ? [m.assetId] : [];
    }),
  );
  return [...account.positions].flatMap(([assetId, p]) => {
    if (held.has(assetId) || p.lots === 0) return [];
    const m = markets.find((x) => x.assetId === assetId) ?? null;
    const mark = m ? marks.get(m.symbol) : undefined;
    const priceTicks = m && mark !== undefined && mark > 0 ? Math.round(mark / usdPerTick(m)) : null;
    return [{ symbol: m?.symbol ?? `asset ${assetId}`, market: m, lots: p.lots, virtualQuoteUsd: p.virtualQuoteUsd, priceTicks }];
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
 * Trades on the market of a halted grid with no feed (one with no stop price: `haltedWithStops`): each one goes to
 * its engine's `onPrice` (which records the price and checks the grid's stop prices; with none set it acts on
 * nothing) and prices the watch; then `toPage`. A throw is logged and goes no further.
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
    outside: (marks) => outsidePositions(grids(), o.account.last(), o.markets(), marks),
    symbols: () => o.markets().map((m) => m.symbol),
    changed: () => o.hub.changed(),
    print,
  });
  o.account.onRead((a) => {
    w.refreshMarks();
    w.run(a.collateralUsd);
  });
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
