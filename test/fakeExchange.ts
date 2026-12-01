import type { PerpMarket } from "../src/phoenix/types.js";
import type { EngineDeps } from "../src/engine.js";
import type { GridState, OurOrder, PlaceAction } from "../src/grid.js";
import type { SyncMarks } from "../src/store/store.js";

// 1 tick = $0.01, 100 lots per base; grid 90–110, 20 levels, mark 100.3 → e0 = 10, size 49 lots
export const MARKET = { symbol: "SOL", assetId: 1, marketPubkey: "book", tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, maintenanceFraction: 0.02 } as PerpMarket;
export const CFG = { symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, marginBudgetUsd: 1000 };
export const SIZE = 49;
export const T = (usd: number) => Math.round(usd * 100);

/** An in-memory exchange: a book of our orders, a position, a slot clock and a saved grid. */
export function fakeExchange(opts: { saved?: GridState | null; sync?: SyncMarks; failPlaces?: number; mayHaveLanded?: boolean } = {}) {
  let slot = 100;
  let failPlaces = opts.failPlaces ?? 0;
  const x = {
    book: [] as OurOrder[],
    position: 0,
    saved: opts.saved ?? (null as GridState | null),
    sync: opts.sync ?? ({ checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 } as SyncMarks),
    /** Every status a save stored, in order. */
    statuses: [] as GridState["status"][],
    /** The order of saves and placements ("save", "place"). */
    order: [] as string[],
    placed: [] as PlaceAction[],
    /** One entry per place transaction: how many orders it carried, and whether it skipped simulation. */
    txs: [] as { n: number; fast: boolean }[],
    cancels: 0,
    logs: [] as string[],
    bookMinSlots: [] as number[],
    checkRequests: 0,
    alerts: [] as string[],
    missed: [] as [number, number][],
    changes: 0,
    closes: [] as string[],
    /** Opening orders, in order. */
    opens: [] as { side: "buy" | "sell"; lots: number }[],
    positionMinSlots: [] as number[],
    slot: () => slot,
    /** A taker fills our order at `priceTicks` in full; returns the stream fill for it. */
    fill(priceTicks: number, seq: string) {
      const i = x.book.findIndex((o) => o.priceTicks === priceTicks);
      const o = x.book.splice(i, 1)[0]!;
      x.position += o.side === "buy" ? o.remainingLots : -o.remainingLots;
      slot += 1;
      return { seq, side: o.side, priceTicks, lots: o.remainingLots, slot, positionAfterLots: x.position };
    },
  };
  const deps: EngineDeps = {
    now: () => 1_700_000_000_000,
    market: async () => MARKET,
    mark: async () => 100.3,
    place: async (actions, o) => {
      x.order.push("place");
      x.txs.push({ n: actions.length, fast: o?.fast === true });
      if (failPlaces > 0) {
        failPlaces--;
        return { ok: false, error: "custom program error", ...(opts.mayHaveLanded ? {} : { landed: "no" as const }) };
      }
      for (const a of actions) {
        x.placed.push(a);
        x.book.push({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots });
      }
      slot += 1;
      return { ok: true, signature: `sig${x.placed.length}`, slot };
    },
    resolveTraderId: async () => 7,
    closeMarket: async (sym, side, lots) => {
      x.closes.push(`${sym} ${side} ${lots}`);
      x.position += side === "buy" ? lots : -lots;
      slot += 1;
      return { ok: true, signature: `close${x.closes.length}`, slot };
    },
    openMarket: async (sym, side, lots) => {
      x.opens.push({ side, lots });
      x.order.push("open");
      x.position += side === "buy" ? lots : -lots;
      slot += 1;
      return { ok: true, signature: "open-sig", slot, limitTicks: 0 };
    },
    takerFill: async () => null,
    requestCheck: () => void x.checkRequests++,
    alert: (kind, msg) => void x.alerts.push(`${kind}: ${msg}`),
    missedFills: (n, since) => void x.missed.push([n, since]),
    changed: () => void x.changes++,
    cancelAll: async () => {
      x.cancels++;
      x.book = [];
      slot += 1;
      return slot;
    },
    readBook: async (_s, _id, minSlot) => (x.bookMinSlots.push(minSlot), { orders: x.book.map((o) => ({ ...o })), midTicks: T(100), top: { bidTicks: T(100) - 1, askTicks: T(100) + 1 }, slot }),
    readPosition: async (_s, minSlot) => (x.positionMinSlots.push(minSlot), { positionLots: x.position, collateralUsd: 1000, slot }),
    save: async (s, sync) => {
      x.order.push("save");
      x.saved = JSON.parse(JSON.stringify(s)) as GridState;
      x.sync = { ...sync };
      x.statuses.push(s.status);
    },
    load: async () => (x.saved ? { state: JSON.parse(JSON.stringify(x.saved)) as GridState, sync: { ...x.sync } } : null),
    log: (l) => x.logs.push(l.msg),
    sleep: async () => undefined,
  };
  return { x, deps };
}

