import { type FillRecord, type GridPnl, type GridState, type MarketParams, notionalUsd } from "../grid.js";
import type { PerpMarket } from "../phoenix/types.js";

/**
 * Where the service keeps its grids and their history: Postgres in production (`pgStore.ts`), memory for
 * tests and the dev server (`memoryStore.ts`). Both behave the same; `test/store/store.contract.ts` holds
 * them to it. Timestamps are epoch milliseconds; prices are ticks and sizes base lots.
 */
export interface SyncMarks { checkedSlot: number; txSlot: number; fillSlot: number; lastLookAt: number }
export interface StoredGrid { id: number; accountId: number; state: GridState; sync: SyncMarks; stoppedAt: number | null }
/** The fields of a grid a list row shows: no fills, resting orders, levels or applied seqs. */
export const SUMMARY_FIELDS = ["config", "market", "status", "haltKind", "haltReason", "stoppedBy", "closed", "startedAt", "e", "e0", "sizeLots", "roundTrips", "spreadUsd", "cashUsd", "feesUsd", "fundingUsd", "basePositionLots"] as const;
export type GridSummaryState = Pick<GridState, (typeof SUMMARY_FIELDS)[number]>;
export interface GridSummary { id: number; accountId: number; state: GridSummaryState; stoppedAt: number | null }
export const summaryOf = (s: GridState): GridSummaryState => Object.fromEntries(SUMMARY_FIELDS.map((k) => [k, s[k]])) as GridSummaryState;
export interface EventRow { id: number; gridId: number; kind: string; message: string; at: number }
export interface OrderTxRow { id: number; gridId: number; kind: "place" | "cancel" | "close" | "open"; signature: string; status: "sent" | "confirmed" | "failed" | "unknown"; levels: number[]; fast: boolean; computeUnits: number | null; microLamports: number | null; slot: number | null; error: string | null; sentAt: number; settledAt: number | null }
export interface AlertRow { id: number; accountId: number; gridId: number | null; kind: string; message: string; at: number }
export interface UsageRow { minute: number; symbol: string; dimension: "kind" | "purpose"; key: string; calls: number; bytes: number; billableCalls: number }
/** One funding payment of the account: `ratePct` and `positionSize` as Phoenix gives them (null when it doesn't). */
export interface FundingRow { symbol: string; at: number; paymentUsd: number; ratePct: number | null; positionSize: number | null }
export interface Page { limit: number; before?: number }
export interface Store {
  /** The account's id, creating its row if missing (its trader and signer are updated if they changed). */
  ensureAccount(a: { vault: string; trader: string; signer: string }): Promise<number>;
  upsertMarkets(markets: PerpMarket[], now: number): Promise<void>;
  /** Inserts a grid as `state.status`; throws `LiveGridExists` when the market already has a live one. */
  createGrid(accountId: number, state: GridState, sync: SyncMarks): Promise<number>;
  /** One transaction: the grid row, its resting orders and its new fills, as the difference from the last save. */
  saveGrid(id: number, state: GridState, sync: SyncMarks): Promise<void>;
  /** Oldest first. `state.fills` is the newest 500 fills, `state.appliedSeqs` the newest 1,000 stream seqs. */
  loadGrids(accountId: number, statuses: GridState["status"][]): Promise<StoredGrid[]>;
  getGrid(id: number): Promise<StoredGrid | null>;
  /** Newest first; `before` is a grid id. `live`: true for starting and running grids, false for the others. */
  listGrids(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<StoredGrid[]>;
  /** `listGrids` with each grid's summary only: no fills, resting orders or seqs are read. */
  listGridSummaries(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<GridSummary[]>;
  /** Newest first; `before` is a fill row id (see `fillsPage` for where to get one). */
  fills(gridId: number, opts: Page): Promise<FillRecord[]>;
  /** `fills`, with `next`: the `before` for the following page, or null when there is none. */
  fillsPage(gridId: number, opts: Page): Promise<{ rows: FillRecord[]; next: number | null }>;
  /** The sums of a grid's fill quotes and fees: they re-derive its `cashUsd` and `feesUsd`. */
  fillTotals(gridId: number): Promise<{ quoteUsd: number; feeUsd: number }>;
  addEvent(gridId: number, kind: string, message: string, at: number): Promise<void>;
  /** Newest first; `before` is an event id. */
  events(gridId: number, opts: Page): Promise<EventRow[]>;
  orderTxSent(row: Omit<OrderTxRow, "id" | "status" | "slot" | "error" | "settledAt">): Promise<number>;
  orderTxSettled(signature: string, r: { status: "confirmed" | "failed" | "unknown"; slot?: number; error?: string; at: number }): Promise<void>;
  /** The account's transactions still `sent` or `unknown`, oldest first. */
  openOrderTxs(accountId: number): Promise<OrderTxRow[]>;
  addAlert(a: Omit<AlertRow, "id">): Promise<number>;
  /** False when the alert is unknown or already dismissed. */
  dismissAlert(id: number, at: number): Promise<boolean>;
  /** Oldest first. */
  openAlerts(accountId: number): Promise<AlertRow[]>;
  /** A row whose (symbol, at) is already stored is left as it is. */
  addFunding(accountId: number, rows: FundingRow[]): Promise<void>;
  /** Over `fromMs <= at < toMs` (no end when `toMs` is null). */
  fundingSum(accountId: number, symbol: string, fromMs: number, toMs: number | null): Promise<number>;
  latestFundingAt(accountId: number): Promise<number | null>;
  /** A second snapshot at the same `at` is ignored. */
  addPnlSnapshot(gridId: number, at: number, markTicks: number, p: GridPnl): Promise<void>;
  /** The newest `limit`, newest first. */
  pnlSnapshots(gridId: number, opts: { limit: number }): Promise<{ at: number; markTicks: number; pnl: GridPnl }[]>;
  /** Adds the counters to the row of the same minute, symbol, dimension and key. */
  addUsage(rows: UsageRow[]): Promise<void>;
  /** Rows with `minute >= sinceMs`, by minute, symbol, dimension, key. */
  usageSince(sinceMs: number): Promise<UsageRow[]>;
}

export class LiveGridExists extends Error {
  constructor(symbol: string) {
    super(`a grid is already live on ${symbol}`);
    this.name = "LiveGridExists";
  }
}

export const LIVE_STATUSES: readonly GridState["status"][] = ["starting", "running"];
export const KEEP_FILLS = 500;
export const KEEP_SEQS = 1_000;

/**
 * A fill record's identity within its grid. Until the engine sets `seq` on every record, one without it
 * gets `via:t:index` (its place in `state.fills`).
 */
export const fillKey = (f: FillRecord, index: number): string => f.seq ?? `${f.via ?? "stream"}:${f.t}:${index}`;

/** A fill's signed quote (+ sell, − buy) and its fee: the maker fee, the taker fee for a close. */
export function fillAmounts(m: MarketParams, f: FillRecord): { quoteUsd: number; feeUsd: number } {
  const n = notionalUsd(m, f.priceTicks, f.lots);
  return { quoteUsd: f.side === "sell" ? n : -n, feeUsd: n * ((f.via === "close" || f.via === "open" ? m.takerFee : m.makerFee) ?? 0) };
}

/** The market fields a grid freezes at start, absent ones left out. */
export function frozenMarket(m: MarketParams): MarketParams {
  const out: MarketParams = { tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals };
  if (m.makerFee !== undefined) out.makerFee = m.makerFee;
  if (m.takerFee !== undefined) out.takerFee = m.takerFee;
  if (m.maxLeverage !== undefined) out.maxLeverage = m.maxLeverage;
  if (m.maintenanceFraction !== undefined) out.maintenanceFraction = m.maintenanceFraction;
  return out;
}

/** What the store keeps of a grid's orders: none once it stopped or halted (cancel-all removed them). */
export const keptResting = (s: GridState): GridState["resting"] => (s.status === "stopped" || s.status === "halted" ? {} : s.resting);
