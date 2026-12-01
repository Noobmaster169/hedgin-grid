// The bot's HTTP API (src/server.ts) and the JSON shapes it returns.
export type Side = "buy" | "sell";
export type Range = "1h" | "24h" | "7d" | "30d";
/** `stopBelow` / `stopAbove`: a trade at or beyond one stops the grid and closes its position. */
/** `investment`: the grid's margin budget (USD), sent on Start; the bot keeps it as `marginBudgetUsd`. */
/** Where a grid is flat: neutral at the price it started at, long at the top of its range, short at the bottom. */
export type GridMode = "neutral" | "long" | "short";
/** `mode`: absent = neutral. */
export interface GridConfig { symbol: string; mode?: GridMode; lower: number; upper: number; levels: number; usdPerOrder: number; investment?: number; marginBudgetUsd?: number; stopBelow?: number; stopAbove?: number }
export interface Resting { side: Side; priceTicks: number; remainingLots: number; counter: boolean }
/** `via`: absent = the fill stream; "book" = found by a book check; "close" = our market close (average price); "open" = a long or short grid's opening order. */
export interface FillRecord { t: number; side: Side; priceTicks: number; lots: number; counter: { side: Side; priceTicks: number } | null; via?: "book" | "close" | "open"; sig?: string; since?: number }
export interface GridStateJson {
  config: GridConfig;
  market: { tickSize: number; baseLotsDecimals: number };
  levelTicks: number[];
  sizeLots: number;
  e0: number;
  e: number;
  resting: Record<string, Resting>;
  roundTrips: number;
  spreadUsd: number;
  /** `starting`: Start is placing its orders (shown like running). */
  status: "starting" | "running" | "stopped" | "halted";
  haltReason: string | null;
  haltKind: "position" | "order" | "book" | "startup" | null;
  /** A halted grid: the position its halting check read (`src/grid.ts` `haltedPosition`); absent when none was stored. */
  haltPositionLots?: number | null;
  traderId: number | null;
  startedAt: number;
  basePositionLots: number;
  fills: FillRecord[];
  /** Why a stopped grid stopped. Absent from bots older than stop prices. */
  stoppedBy?: "user" | "stop-below" | "stop-above" | "open-failed" | null;
}
/** The grid's P&L: `total = matched − fees + funding + floating`. */
export interface GridPnl { matchedUsd: number; feesUsd: number; fundingUsd: number; floatingUsd: number; totalUsd: number; positionLots: number }
/** A trade the bot's fill stream decoded on the running market; `blockTime` = when it landed (ms), null for a moment after; `t` = when it arrived. */
export interface LiveTrade { signature: string; t: number; blockTime?: number | null; takerSide: Side; lots: number; priceTicks: number; ours: boolean }
/** The bot's live feed: the fill stream's status ("off" while no grid runs) and each market's latest trades, by symbol. */
export interface LiveState { stream: "off" | "connecting" | "live" | "offline"; streamSince: number; trades: Record<string, LiveTrade[]>; rpcProjected30dUsd: number | null }
/** Shown in red under the header. Conditions (halt, stream down) clear by themselves; events need a dismiss. `gridId`: the grid it is about, null for the account's. */
/** `over-allocated`, `margin-low`, `grid-over-budget`: the bot's account guard, shown while they hold. */
export interface Alert { id: string; kind: "halt" | "resume-failed" | "stream-down" | "over-allocated" | "margin-low" | "grid-over-budget" | "missed-while-live" | "close-failed" | "close-unconfirmed" | "stop-triggered" | "duplicate-grid"; message: string; at: number | null; dismissible: boolean; gridId: number | null }
/** The bot's view of a grid's market: the last book mid, its position and the account's collateral, and when it was read. */
export interface GridView { midTicks: number | null; positionLots: number | null; collateralUsd: number | null; at: number | null }
/** A grid's margin, from the bot's src/margin.ts (`initialMarginUsd`/`requiredMarginUsd` are NaN, sent as null, when max leverage is unknown). */
export interface GridMargin { longLots: number; shortLots: number; initialMarginUsd: number; positionMaintenanceUsd: number; requiredMarginUsd: number; requiredSide: "long" | "short"; requiredPriceUsd: number; budgetLeftUsd: number; liqDown: number | null; liqUp: number | null; leverage: number }
/** A line of a grid's log, oldest first. */
export interface LogLine { t: number; kind?: string; msg: string }
/**
 * What the bot says of a grid beyond its status: `resuming` while its resume after a restart waits or runs,
 * `resume-failed` once that failed (unmanaged), `view-error` when its numbers could not be computed (it runs on).
 */
export type GridNote = "resuming" | "resume-failed" | "view-error";
/** A live or halted grid in the state push: `grid.fills` holds its newest 100 fills (the rest: `api.fills`). */
export interface LiveGrid { id: number; grid: GridStateJson; pnl: GridPnl | null; margin: GridMargin | null; view: GridView; log: LogLine[]; note?: GridNote }
export interface BotState {
  /**
   * `collateralUsd`/`at`: the last account read (null before the first). `allocatedUsd`: what the grids' budgets
   * hold now (each budget left, halted grids' included); `freeUsd` = equity − allocated (src/margin.ts `accountMargin`).
   */
  /**
   * `equityUsd` (null before the first read, and while a position outside the grids cannot be priced; `freeUsd` too),
   * `cancelMarginUsd`, `maintenanceMarginUsd`: the bot's estimates. `outsideMarginUsd`: the initial margin of the
   * positions on markets with no grid (part of `allocatedUsd`); `outside`: those positions, `priced` false when the
   * bot could not read Phoenix's mark for one. Both absent from bots older than this.
   */
  account: { vault: string; trader: string; collateralUsd: number | null; allocatedUsd: number; freeUsd: number | null; initialMarginUsd: number; equityUsd: number | null; cancelMarginUsd: number; maintenanceMarginUsd: number; outsideMarginUsd?: number; outside?: { symbol: string; lots: number; priced: boolean }[]; at: number | null };
  /** Every live and halted grid, oldest first. */
  grids: LiveGrid[];
  alerts: Alert[];
  live: LiveState;
  bookCheckSeconds: number;
  maxGrids: number;
  /** A long or short grid's opening order fills at most this many ticks past the best price (absent from older bots: 3). */
  openMaxTicks?: number;
  /** Set only by scripts/dev-server.ts: a fake exchange, nothing reaches Phoenix. */
  simulated?: boolean;
}
/** A list row's grid: no fills, resting orders or levels. */
export type GridSummaryJson = Pick<GridStateJson, "config" | "market" | "status" | "haltKind" | "haltReason" | "stoppedBy" | "startedAt" | "e" | "e0" | "sizeLots" | "roundTrips" | "spreadUsd" | "basePositionLots"> & { closed: boolean; cashUsd: number; feesUsd: number; fundingUsd: number };
/** A row of `GET /api/grids`: `margin` and `view` only while it is live. */
export interface GridRow { id: number; grid: GridSummaryJson; stoppedAt: number | null; pnl: GridPnl | null; margin?: GridMargin | null; view?: GridView }
/** `GET /api/grids/:id`: the live grid (with its margin, view and log) or the stored one; every fill kept in it (up to 500). */
export interface GridDetail { id: number; grid: GridStateJson; stoppedAt: number | null; pnl: GridPnl | null; margin?: GridMargin | null; view?: GridView; log?: LogLine[] }
export interface EventRow { id: number; gridId: number; kind: string; message: string; at: number }
export interface PnlSnapshot { at: number; markTicks: number; pnl: GridPnl }
export interface Market { symbol: string; tickSize: number; baseLotsDecimals: number; makerFee: number; takerFee: number; maxLeverage: number; name?: string; logoUri?: string | null; assetClass?: string; maintenanceFraction?: number }
export type CloseResult = { lots: number; side: Side; signature: string } | { nothing: string } | { error: string; mayLand?: boolean };
export interface UsageRow { key: string; calls: number; bytes: number; costUsd: number }
export interface UsageReport {
  since: number;
  range: Range;
  totals: { calls: number; bytes: number; costUsd: number };
  byKind: UsageRow[];
  byPurpose: UsageRow[];
  series: { t: number; bytes: Record<string, number> }[];
  projected30dUsd: number;
}

/** USD per tick for a market (matches the bot's usdPerTick). */
export const tickUsd = (m: { tickSize: number; baseLotsDecimals: number }) => m.tickSize / 10 ** (6 - m.baseLotsDecimals);
export const lotsToBase = (lots: number, m: { baseLotsDecimals: number }) => lots / 10 ** m.baseLotsDecimals;

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

export const api = {
  state: () => call<BotState>("/api/state"),
  markets: () => call<Market[]>("/api/markets"),
  rpcUsage: (range: Range, symbol?: string) => call<UsageReport>(`/api/rpc-usage?range=${range}${symbol ? `&symbol=${symbol}` : ""}`),
  grids: (q: { status?: "live" | "all"; before?: number } = {}) => call<GridRow[]>(`/api/grids?${new URLSearchParams({ status: q.status ?? "all", ...(q.before !== undefined ? { before: String(q.before) } : {}) })}`),
  grid: (id: number) => call<GridDetail>(`/api/grids/${id}`),
  fills: (id: number, before?: number) => call<{ rows: FillRecord[]; next: number | null }>(`/api/grids/${id}/fills${before !== undefined ? `?before=${before}` : ""}`),
  events: (id: number, before?: number) => call<EventRow[]>(`/api/grids/${id}/events${before !== undefined ? `?before=${before}` : ""}`),
  pnl: (id: number) => call<PnlSnapshot[]>(`/api/grids/${id}/pnl`),
  start: (cfg: GridConfig) => call<{ ok: true; id: number }>("/api/grids", cfg),
  stop: (id: number, close: boolean) => call<{ ok: true; closed?: CloseResult }>(`/api/grids/${id}/stop`, { close }),
  closePosition: (symbol: string) => call<CloseResult>("/api/close-position", { symbol }),
  dismissAlert: (id: string) => call<{ ok: true }>("/api/alerts/dismiss", { id }),
};

/** Decimals that show one tick (e.g. $0.01 → 2). */
export const priceDecimals = (m: { tickSize: number; baseLotsDecimals: number }) => Math.min(10, Math.max(0, Math.ceil(-Math.log10(tickUsd(m)) - 1e-9)));
