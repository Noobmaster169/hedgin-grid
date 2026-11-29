// The bot's HTTP API (src/server.ts) and the JSON shapes it returns.
export type Side = "buy" | "sell";
export type Range = "1h" | "24h" | "7d" | "30d";
/** `stopBelow` / `stopAbove`: a trade at or beyond one stops the grid and closes its position. */
/** `investment`: the grid's margin budget (USD), sent on Start; the bot keeps it as `marginBudgetUsd`. */
export interface GridConfig { symbol: string; lower: number; upper: number; levels: number; usdPerOrder: number; investment?: number; marginBudgetUsd?: number; stopBelow?: number; stopAbove?: number }
export interface Resting { side: Side; priceTicks: number; remainingLots: number; counter: boolean }
/** `via`: absent = the fill stream; "book" = found by a book check; "close" = our market close (average price). */
export interface FillRecord { t: number; side: Side; priceTicks: number; lots: number; counter: { side: Side; priceTicks: number } | null; via?: "book" | "close"; sig?: string; since?: number }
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
  traderId: number | null;
  startedAt: number;
  basePositionLots: number;
  fills: FillRecord[];
  /** Why a stopped grid stopped. Absent from bots older than stop prices. */
  stoppedBy?: "user" | "stop-below" | "stop-above" | null;
}
/** The grid's P&L: `total = matched − fees + funding + floating`. */
export interface GridPnl { matchedUsd: number; feesUsd: number; fundingUsd: number; floatingUsd: number; totalUsd: number; positionLots: number }
/** A trade the bot's fill stream decoded on the running market; `blockTime` = when it landed (ms), null for a moment after; `t` = when it arrived. */
export interface LiveTrade { signature: string; t: number; blockTime?: number | null; takerSide: Side; lots: number; priceTicks: number; ours: boolean }
/** The bot's live feed: the fill stream's status ("off" while no grid runs) and its latest trades. */
export interface LiveState { stream: "off" | "connecting" | "live" | "offline"; streamSince?: number; trades: LiveTrade[]; tradesSymbol: string; rpcProjected30dUsd: number | null }
/** Shown in red under the header. Conditions (halt, stream down) clear by themselves; events need a dismiss. */
export interface Alert { id: string; kind: "halt" | "stream-down" | "missed-while-live" | "close-failed" | "close-unconfirmed" | "stop-triggered" | "duplicate-grid"; message: string; at: number | null; dismissible: boolean }
export interface BotState {
  grid: GridStateJson | null;
  /** The engine's log lines. */
  fills: { t: number; kind?: string; msg: string }[];
  view: { midTicks: number | null; positionLots: number | null; collateralUsd: number | null; at: number | null };
  vault: string;
  trader: string;
  bookCheckSeconds: number;
  /** Absent from bots older than the live feed. */
  live?: LiveState;
  /** Absent from bots older than alerts. */
  alerts?: Alert[];
  /** Absent from bots older than P&L tracking; null while there is no grid. */
  pnl?: GridPnl | null;
  /** Set only by scripts/dev-server.ts: a fake exchange, nothing reaches Phoenix. */
  simulated?: boolean;
}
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
  rpcUsage: (range: Range) => call<UsageReport>(`/api/rpc-usage?range=${range}`),
  start: (cfg: GridConfig) => call<{ ok: true }>("/api/start", cfg),
  stop: (close: boolean) => call<{ ok: true; closed?: CloseResult }>("/api/stop", { close }),
  closePosition: (symbol: string) => call<CloseResult>("/api/close-position", { symbol }),
  dismissAlert: (id: string) => call<{ ok: true }>("/api/alerts/dismiss", { id }),
};

/** Decimals that show one tick (e.g. $0.01 → 2). */
export const priceDecimals = (m: { tickSize: number; baseLotsDecimals: number }) => Math.min(10, Math.max(0, Math.ceil(-Math.log10(tickUsd(m)) - 1e-9)));
