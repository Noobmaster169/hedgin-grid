/**
 * The futures grid, pure. The whole grid state is `e`, the empty level: buys rest at every level below it
 * and sells at every level above it. `e0` is the level the grid is flat at: the mark's level for a neutral
 * grid, the top for a long one, the bottom for a short one (which open the gap at Start, `openingOrder`). A
 * pure grid always satisfies position = base + sizeLots × (e0 − e) + partial fills on resting orders. Every function returns a
 * new state and never mutates its input.
 */

/** Where the grid is flat: neutral at the mark, long at the top of the range, short at the bottom. */
export type GridMode = "neutral" | "long" | "short";
export interface GridConfig {
  symbol: string;
  /** Absent = neutral (every grid saved before modes). */
  mode?: GridMode;
  lower: number;
  upper: number;
  levels: number;
  usdPerOrder: number;
  /** Stop prices (USD): a trade at or beyond one stops the grid and closes its position at market. */
  stopBelow?: number;
  stopAbove?: number;
  /** This grid's share of the account's collateral (USD); absent on grids started before it was set. */
  marginBudgetUsd?: number;
}
/** Fees are fractions of notional (0.00005 = 0.5 bps); absent on grids saved before P&L was tracked. */
/** `tierMaxLots`: the largest position (lots) Phoenix's top leverage tier applies to; only known at Start, not saved. */
export interface MarketParams { tickSize: number; baseLotsDecimals: number; makerFee?: number; takerFee?: number; maxLeverage?: number; maintenanceFraction?: number; tierMaxLots?: number }
export type Side = "buy" | "sell";
/** Why a grid halted: its position changed outside the grid, an order it didn't place, an empty book, or a failed start. */
export type HaltKind = "position" | "order" | "book" | "startup";
/**
 * One fill of one of our orders, kept for the terminal's chart markers and fills list. `via`: absent = the
 * fill stream; "book" = a fill the stream missed that a book check found (price = the order's price, time =
 * when it was found); "close" = our market order closing the position (price = its average).
 */
export interface FillRecord {
  t: number;
  side: Side;
  priceTicks: number;
  lots: number;
  counter: { side: Side; priceTicks: number } | null;
  via?: "book" | "close" | "open";
  /** The fill's transaction (stream and close fills), to match Phoenix's indexed record of it. */
  sig?: string;
  /** Book-check fills: it happened between `since` and `t` (the last look and the check that found it). */
  since?: number;
  /** The fill's identity within its grid: `signature:eventIndex` for a stream fill, made by the engine for others. */
  seq?: string;
}
export interface Resting { side: Side; priceTicks: number; remainingLots: number; counter: boolean }
export interface GridState {
  config: GridConfig;
  market: MarketParams;
  /** N+1 level prices in ticks, ascending. */
  levelTicks: number[];
  sizeLots: number;
  e0: number;
  e: number;
  /** Level index → the order the grid believes rests there. */
  resting: Record<number, Resting>;
  /** The last 1,000 fill keys applied. */
  appliedSeqs: string[];
  roundTrips: number;
  spreadUsd: number;
  /** `starting`: inserted at Start, orders on their way, trader id not yet known. */
  status: "starting" | "running" | "stopped" | "halted";
  haltReason: string | null;
  traderId: number | null;
  startedAt: number;
  /** The market's position when the grid started (Stop leaves positions open); reconcile measures from it. */
  basePositionLots: number;
  haltKind: HaltKind | null;
  /**
   * A halted grid: the market's position the halting check read (null or absent when none was read, or the grid
   * halted before this was stored). Its stop, and Stop's close, close this less the base, and nothing when the
   * position is no longer it (`haltedPosition`).
   */
  haltPositionLots?: number | null;
  /** The last 500 fills, newest last. */
  fills: FillRecord[];
  /**
   * Quote the grid's own fills moved: + for a sell, − for a buy, at each fill's price (a close included).
   * With the grid's position at the mark it gives the grid's whole P&L before fees and funding.
   */
  cashUsd: number;
  /** Fees the grid's fills paid: the maker fee on every grid fill, the taker fee on a close. */
  feesUsd: number;
  /** Funding paid (−) or received (+) on this market since the grid started, from Phoenix's funding history. */
  fundingUsd: number;
  /** Why a stopped grid stopped: the operator, or one of its stop prices. Null while it runs. */
  stoppedBy: "user" | "stop-below" | "stop-above" | "open-failed" | null;
  /** The grid's inventory was closed at market when it stopped: it holds nothing any more. */
  closed: boolean;
}
/** A grid's P&L. `total = matched − fees + funding + floating`. */
export interface GridPnl {
  /** Spread of completed round trips, before fees. */
  matchedUsd: number;
  feesUsd: number;
  fundingUsd: number;
  /** What the grid's open inventory has gained or lost against the price given. */
  floatingUsd: number;
  totalUsd: number;
  /** The grid's own part of the position, in lots. */
  positionLots: number;
}
/** One fill of one of our orders; `side` is OUR side. */
export interface Fill { seq: string; priceTicks: number; lots: number; side: Side }
export interface OurOrder { side: Side; priceTicks: number; remainingLots: number }
export type PlaceAction = { kind: "place"; level: number; side: Side; priceTicks: number; lots: number };
export type Action = PlaceAction | { kind: "halt"; reason: string };

export const MAX_LEVELS = 60;
const KEEP_SEQS = 1_000;

/** USD value of one price tick (same formula as the vault's `tickUsd`). */
export const usdPerTick = (m: MarketParams) => m.tickSize / 10 ** (6 - m.baseLotsDecimals);
const lotsPerBase = (m: MarketParams) => 10 ** m.baseLotsDecimals;

export function buildGrid(cfg: GridConfig, m: MarketParams, mark: number, now: number): GridState | { error: string } {
  const { lower, upper, levels: n, usdPerOrder } = cfg;
  if (!Number.isInteger(n) || n < 2 || n > MAX_LEVELS) return { error: `levels must be a whole number from 2 to ${MAX_LEVELS}` };
  if (!(lower > 0) || !(upper > lower)) return { error: "lower must be positive and below upper" };
  if (!(usdPerOrder > 0)) return { error: "usdPerOrder must be positive" };
  if (!(mark >= lower && mark <= upper)) return { error: `mark ${mark} is outside the range ${lower}–${upper}` };
  if (cfg.stopBelow !== undefined && !(cfg.stopBelow > 0 && cfg.stopBelow < lower)) return { error: "the lower stop price must be positive and below the range" };
  if (cfg.stopAbove !== undefined && !(cfg.stopAbove > upper)) return { error: "the upper stop price must be above the range" };
  const tick = usdPerTick(m);
  const levelTicks = Array.from({ length: n + 1 }, (_, k) => Math.round((lower + (k * (upper - lower)) / n) / tick));
  for (let k = 1; k <= n; k++) if (levelTicks[k]! <= levelTicks[k - 1]!) return { error: "levels too close: two levels round to the same tick" };
  const sizeLots = Math.floor((usdPerOrder / mark) * lotsPerBase(m));
  if (sizeLots < 1) return { error: "usdPerOrder is below one base lot" };
  const markTicks = mark / tick;
  let e = 0;
  for (let k = 1; k <= n; k++) if (Math.abs(levelTicks[k]! - markTicks) < Math.abs(levelTicks[e]! - markTicks)) e = k;
  const e0 = cfg.mode === "long" ? n : cfg.mode === "short" ? 0 : e;
  const resting: Record<number, Resting> = {};
  for (let k = 0; k <= n; k++) if (k !== e) resting[k] = { side: k < e ? "buy" : "sell", priceTicks: levelTicks[k]!, remainingLots: sizeLots, counter: false };
  return {
    config: cfg, market: m, levelTicks, sizeLots, e0, e, resting,
    appliedSeqs: [], roundTrips: 0, spreadUsd: 0, status: "running", haltReason: null, traderId: null, startedAt: now, basePositionLots: 0, haltKind: null, fills: [],
    cashUsd: 0, feesUsd: 0, fundingUsd: 0, stoppedBy: null, closed: false,
  };
}

/**
 * The position a long or short grid opens at Start, before its limit orders: one order's size for every level
 * between where it rests and where it is flat. Null for a neutral grid, or one already at its flat edge.
 */
export function openingOrder(s: Pick<GridState, "sizeLots" | "e0" | "e">): { side: Side; lots: number } | null {
  const lots = s.sizeLots * (s.e0 - s.e);
  return lots === 0 ? null : { side: lots > 0 ? "buy" : "sell", lots: Math.abs(lots) };
}

/** The grid with its opening booked at `priceTicks` and `feeRate` (Start's margin check and the page's estimate). */
export function withOpening(s: GridState, priceTicks: number, feeRate: number | undefined): GridState {
  const o = openingOrder(s);
  return o ? withFill(s, o.side, priceTicks, o.lots, { rate: feeRate }) : s;
}

/** The orders to place at Start: what `buildGrid` put in `resting`, lowest level first. */
export function initialActions(s: GridState): Action[] {
  return Object.entries(s.resting)
    .map(([k, r]) => ({ kind: "place" as const, level: Number(k), side: r.side, priceTicks: r.priceTicks, lots: r.remainingLots }))
    .sort((a, b) => a.level - b.level);
}

const clone = (s: GridState): GridState => ({ ...s, resting: Object.fromEntries(Object.entries(s.resting).map(([k, r]) => [k, { ...r }])), appliedSeqs: [...s.appliedSeqs] });

function place(s: GridState, level: number, side: Side, counter: boolean): PlaceAction {
  const priceTicks = s.levelTicks[level]!;
  s.resting[level] = { side, priceTicks, remainingLots: s.sizeLots, counter };
  return { kind: "place", level, side, priceTicks, lots: s.sizeLots };
}

function halt(s: GridState, reason: string, kind: HaltKind): { state: GridState; actions: Action[] } {
  return { state: { ...s, status: "halted", haltReason: reason, haltKind: kind }, actions: [{ kind: "halt", reason }] };
}

/**
 * A fill from the stream. A buy fill counts against the highest resting buy, a sell fill against the
 * lowest resting sell (a slid order rests off its level; the fill price is only logged). A full fill
 * moves `e` to that level and places the counter order one level away.
 */
export function applyFill(s0: GridState, f: Fill): { state: GridState; actions: Action[] } {
  if (s0.status !== "running" || s0.appliedSeqs.includes(f.seq)) return { state: s0, actions: [] };
  const s = clone(s0);
  s.appliedSeqs = [...s.appliedSeqs, f.seq].slice(-KEEP_SEQS);
  const levels = Object.entries(s.resting).filter(([, r]) => r.side === f.side).map(([k]) => Number(k));
  if (!levels.length) return { state: s, actions: [] }; // nothing to match: the next book check sorts it out
  const k = f.side === "buy" ? Math.max(...levels) : Math.min(...levels);
  const r = s.resting[k]!;
  const applied = Math.min(f.lots, r.remainingLots);
  r.remainingLots -= applied;
  book(s, f.side, f.priceTicks, applied, s.market.makerFee);
  if (r.remainingLots > 0) return { state: s, actions: [] };
  delete s.resting[k];
  if (closesTrip(s, f.side, k)) {
    s.roundTrips += 1;
    s.spreadUsd += tripSpreadUsd(s, k, r);
  }
  s.e = k;
  const target = f.side === "buy" ? k + 1 : k - 1;
  if (target < 0 || target >= s.levelTicks.length || s.resting[target]) return { state: s, actions: [] };
  return { state: s, actions: [place(s, target, f.side === "buy" ? "sell" : "buy", true)] };
}

/**
 * Whether a full fill at level `k` completes a round trip: it does when it reduces the grid's inventory (a
 * sell while the grid is long, a buy while it is short), and opens one when it adds to it. The grid is long
 * below its starting level and short above, so a sell at or below `e0` closes, and a buy at or above it.
 * Counting every counter order's fill instead would count a re-entry after a trip as a second trip.
 */
const closesTrip = (s: GridState, side: Side, k: number) => (side === "sell" ? k <= s.e0 : k >= s.e0);

/**
 * What the round trip that an order at level `k` completes earned, before fees: the gap between the
 * price it rested at and the level its opening order filled at (the one below a sell, above a buy), on one
 * order's size. From the real tick prices, so it matches the quote the two fills moved.
 */
function tripSpreadUsd(s: GridState, k: number, r: Resting): number {
  const opened = s.levelTicks[r.side === "sell" ? k - 1 : k + 1];
  if (opened === undefined) return 0;
  return notionalUsd(s.market, Math.abs(r.priceTicks - opened), s.sizeLots);
}

/** USD value of `lots` at `priceTicks`. */
export const notionalUsd = (m: MarketParams, priceTicks: number, lots: number) => (lots / lotsPerBase(m)) * priceTicks * usdPerTick(m);

/** Books one fill's quote and fee on the grid (mutates `s`, which the caller owns). */
function book(s: { market: MarketParams; cashUsd: number; feesUsd: number }, side: Side, priceTicks: number, lots: number, feeRate: number | undefined) {
  const n = notionalUsd(s.market, priceTicks, lots);
  s.cashUsd = (s.cashUsd ?? 0) + (side === "sell" ? n : -n);
  s.feesUsd = (s.feesUsd ?? 0) + n * (feeRate ?? 0);
}

/** The grid with one fill's quote and fee booked: `feeUsd` when the event states it, else the market's fee rate. */
export function withFill(s: GridState, side: Side, priceTicks: number, lots: number, fee: { usd: number } | { rate: number | undefined }): GridState {
  const out = { ...s };
  book(out, side, priceTicks, lots, "rate" in fee ? fee.rate : 0);
  if ("usd" in fee) out.feesUsd += fee.usd;
  return out;
}

/**
 * The grid's P&L at `priceTicks` (the mark, or the last trade). Floating = what is left of the fills' quote
 * and the inventory's value once the matched spread is taken out, so the parts always add up to the total.
 */
export function gridPnl(s: PnlFields, priceTicks: number | null): GridPnl {
  const positionLots = s.closed ? 0 : expectedPosition(s) - (s.basePositionLots ?? 0);
  const [cash, fees, funding] = [s.cashUsd ?? 0, s.feesUsd ?? 0, s.fundingUsd ?? 0];
  // a flat grid needs no price; an inventory with no price yet floats at 0 until the first trade or book check
  const floatingUsd = positionLots === 0 ? cash - s.spreadUsd : priceTicks === null ? 0 : cash + notionalUsd(s.market, priceTicks, positionLots) - s.spreadUsd;
  return { matchedUsd: s.spreadUsd, feesUsd: fees, fundingUsd: funding, floatingUsd, totalUsd: s.spreadUsd - fees + funding + floatingUsd, positionLots };
}

/** Which stop price a trade at `priceUsd` reaches, if any. */
export function stopTrigger(cfg: GridConfig, priceUsd: number): "stop-below" | "stop-above" | null {
  if (!(priceUsd > 0)) return null;
  if (cfg.stopBelow !== undefined && priceUsd <= cfg.stopBelow) return "stop-below";
  if (cfg.stopAbove !== undefined && priceUsd >= cfg.stopAbove) return "stop-above";
  return null;
}

/**
 * A grid saved before P&L was tracked: its quote is rebuilt from where it stands, its fees from the fill
 * records it still has.
 */
export function withPnlFields(g: GridState): GridState {
  if (g.cashUsd !== undefined) return { ...g, feesUsd: g.feesUsd ?? 0, fundingUsd: g.fundingUsd ?? 0, stoppedBy: g.stoppedBy ?? null, closed: g.closed ?? false };
  // a pure grid's quote is its matched spread minus what its open inventory cost: the levels between the
  // empty level and where it started, each bought (below) or sold (above) once. Exact whatever the history.
  let cashUsd = g.spreadUsd;
  for (let k = Math.min(g.e, g.e0); k <= Math.max(g.e, g.e0); k++) {
    if (g.e < g.e0 && k < g.e0) cashUsd -= notionalUsd(g.market, g.levelTicks[k]!, g.sizeLots);
    if (g.e > g.e0 && k > g.e0) cashUsd += notionalUsd(g.market, g.levelTicks[k]!, g.sizeLots);
  }
  // fees only from the records that are left (the last 500): older ones are unknown
  const acc = { market: g.market, cashUsd: 0, feesUsd: 0 };
  for (const f of g.fills ?? []) book(acc, f.side, f.priceTicks, f.lots, f.via === "close" ? g.market.takerFee : g.market.makerFee);
  return { ...g, cashUsd, feesUsd: acc.feesUsd, fundingUsd: 0, stoppedBy: null, closed: false };
}

/**
 * Partial fills a book check found on orders that still rest: where the book shows less remaining than the
 * grid believed, on the same level and side. Their quote and maker fee, and a record each.
 */
export function partialsFound(before: GridState, after: GridState, t: number): { records: FillRecord[]; cashUsd: number; feesUsd: number } {
  const acc = { market: before.market, cashUsd: 0, feesUsd: 0 };
  const records: FillRecord[] = [];
  for (const [k, a] of Object.entries(after.resting)) {
    const b = before.resting[Number(k)];
    if (!b || b.side !== a.side || b.priceTicks !== a.priceTicks || b.remainingLots <= a.remainingLots) continue;
    const lots = b.remainingLots - a.remainingLots;
    book(acc, a.side, a.priceTicks, lots, before.market.makerFee);
    records.push({ t, side: a.side, priceTicks: a.priceTicks, lots, counter: null, via: "book" });
  }
  return { records, cashUsd: acc.cashUsd, feesUsd: acc.feesUsd };
}

/** What a grid's position needs; with no `resting` (a list row) there are no partial fills: a stopped grid has none. */
export type PositionFields = Pick<GridState, "sizeLots" | "e0" | "e" | "basePositionLots"> & { resting?: GridState["resting"] };
/** What a grid's P&L needs (a full state, or a list row's summary). */
export type PnlFields = PositionFields & Pick<GridState, "market" | "spreadUsd" | "cashUsd" | "feesUsd" | "fundingUsd" | "closed">;

/**
 * The position a halted grid's close compares with: the one its halting check read, or, when none was stored, the
 * one the grid expects (`expectedPosition`). The bot and the page's Stop modal both use it.
 */
export function haltedPosition(s: PositionFields & { haltPositionLots?: number | null }): number {
  return s.haltPositionLots ?? expectedPosition(s);
}

/** The position a pure grid holds: its base, one order per level the empty level moved, and partial fills. */
export function expectedPosition(s: PositionFields): number {
  const partial = Object.values(s.resting ?? {}).reduce((sum, r) => sum + (r.side === "buy" ? 1 : -1) * (s.sizeLots - r.remainingLots), 0);
  return (s.basePositionLots ?? 0) + s.sizeLots * (s.e0 - s.e) + partial;
}

/**
 * The fills a book check found: every level the empty level passed between `before` and `after`, in the
 * order they fill (buys from the top down, sells from the bottom up), each with its counter order, and the
 * quote and maker fees they moved. A move that returned to where it started between two checks leaves no
 * trace and records nothing.
 */
export function missedFills(before: GridState, after: GridState, t: number): { records: FillRecord[]; roundTrips: number; spreadUsd: number; cashUsd: number; feesUsd: number } {
  const records: FillRecord[] = [];
  let roundTrips = 0;
  let spreadUsd = 0;
  const acc = { market: before.market, cashUsd: 0, feesUsd: 0 };
  const down = after.e < before.e;
  for (let k = down ? before.e - 1 : before.e + 1; down ? k >= after.e : k <= after.e; k += down ? -1 : 1) {
    const r = before.resting[k];
    const side: Side = down ? "buy" : "sell";
    const target = down ? k + 1 : k - 1;
    if (closesTrip(before, side, k)) {
      roundTrips += 1;
      spreadUsd += tripSpreadUsd(before, k, r ?? { side, priceTicks: before.levelTicks[k]!, remainingLots: before.sizeLots, counter: true });
    }
    // what was still resting: a part the stream already reported is already booked
    const lots = r?.remainingLots ?? before.sizeLots;
    const priceTicks = r?.priceTicks ?? before.levelTicks[k]!;
    book(acc, side, priceTicks, lots, before.market.makerFee);
    records.push({ t, side, priceTicks, lots, counter: { side: down ? "sell" : "buy", priceTicks: before.levelTicks[target]! }, via: "book" });
  }
  return { records, roundTrips, spreadUsd, cashUsd: acc.cashUsd, feesUsd: acc.feesUsd };
}

/**
 * Book orders → the levels the layout wants, one side at a time: first orders at a level's exact price,
 * then orders at the price the grid last saw resting on a level, then any other (slid) order to the
 * nearest level still free. Null when an order fits no free level of its side.
 */
function assignLevels(s: GridState, prev: Record<number, Resting>, book: OurOrder[]): Map<number, OurOrder> | null {
  const n = s.levelTicks.length - 1;
  const seen = new Map<number, OurOrder>();
  for (const side of ["buy", "sell"] as const) {
    const free = new Set<number>();
    for (let k = 0; k <= n; k++) if (k !== s.e && (k < s.e ? "buy" : "sell") === side) free.add(k);
    let left = book.filter((o) => o.side === side);
    const take = (match: (o: OurOrder, k: number) => boolean) => {
      left = left.filter((o) => {
        const k = [...free].find((lv) => match(o, lv));
        if (k === undefined) return true;
        free.delete(k);
        seen.set(k, o);
        return false;
      });
    };
    take((o, k) => o.priceTicks === s.levelTicks[k]);
    take((o, k) => prev[k]?.side === side && prev[k]!.priceTicks === o.priceTicks);
    for (const o of left) {
      let best: number | null = null;
      for (const k of free) if (best === null || Math.abs(s.levelTicks[k]! - o.priceTicks) < Math.abs(s.levelTicks[best]! - o.priceTicks)) best = k;
      if (best === null) return null;
      free.delete(best);
      seen.set(best, o);
    }
  }
  return seen;
}

/**
 * The safety net: our orders on the book plus the settled position are the truth. Recovers `e` from the
 * position, re-places missing orders, and halts on anything a pure grid can't explain.
 */
export function reconcile(s0: GridState, book: OurOrder[], positionLots: number): { state: GridState; actions: Action[] } {
  if (s0.status !== "running") return { state: s0, actions: [] };
  const n = s0.levelTicks.length - 1;
  // 1. e* from the position, net of partial fills on resting orders
  const partial = book.reduce((sum, o) => sum + (o.side === "buy" ? 1 : -1) * (s0.sizeLots - o.remainingLots), 0);
  const moved = (positionLots - (s0.basePositionLots ?? 0) - partial) / s0.sizeLots;
  // 2. a position no pure grid explains
  if (!Number.isInteger(moved)) return halt(s0, `position ${positionLots} lots is not a whole number of grid orders (size ${s0.sizeLots}); it changed outside the grid`, "position");
  const eStar = s0.e0 - moved;
  if (eStar < 0 || eStar > n) return halt(s0, `position ${positionLots} lots is beyond the grid's range; it changed outside the grid`, "position");
  // 5. sanity stop: a pure grid always has orders resting; an empty book means we are not seeing ours
  if (book.length === 0) return halt(s0, "none of our orders are on the book (wrong trader id?)", "book");
  // 3. missed fills
  const s = clone(s0);
  s.e = eStar;
  // 4. the layout for e against the book
  const prev = s0.resting;
  // a slid buy only ever rests lower than its level, a slid sell higher: neither can reach the empty level
  const emptyTicks = s.levelTicks[s.e]!;
  const stray = book.find((o) => (o.side === "buy" ? o.priceTicks >= emptyTicks : o.priceTicks <= emptyTicks));
  const seen = stray ? null : assignLevels(s, prev, book);
  if (!seen) {
    const o = stray ?? book[0]!;
    return halt(s0, `unexpected ${o.side} order at $${+(o.priceTicks * usdPerTick(s0.market)).toFixed(6)} on the book`, "order");
  }
  s.resting = {};
  const actions: Action[] = [];
  for (let k = 0; k <= n; k++) {
    if (k === s.e) continue;
    const side: Side = k < s.e ? "buy" : "sell";
    const o = seen.get(k);
    const counter = prev[k]?.side === side ? prev[k]!.counter : true;
    if (o) s.resting[k] = { side, priceTicks: o.priceTicks, remainingLots: o.remainingLots, counter };
    else actions.push(place(s, k, side, counter));
  }
  return { state: s, actions };
}
