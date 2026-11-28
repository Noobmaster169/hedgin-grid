// The bot's HTTP API (src/server.ts) and the JSON shapes it returns.
export type Side = "buy" | "sell";
export type Range = "1h" | "24h" | "7d" | "30d";
export interface GridConfig { symbol: string; lower: number; upper: number; levels: number; usdPerOrder: number }
export interface Resting { side: Side; priceTicks: number; remainingLots: number; counter: boolean }
export interface FillRecord { t: number; side: Side; priceTicks: number; lots: number; counter: { side: Side; priceTicks: number } | null }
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
  status: "running" | "stopped" | "halted";
  haltReason: string | null;
  haltKind: "position" | "order" | "book" | "startup" | null;
  traderId: number | null;
  startedAt: number;
  basePositionLots: number;
  fills: FillRecord[];
}
export interface BotState {
  grid: GridStateJson | null;
  /** The engine's log lines. */
  fills: { t: number; msg: string }[];
  view: { midTicks: number | null; positionLots: number | null; collateralUsd: number | null; at: number | null };
  vault: string;
  trader: string;
  bookCheckSeconds: number;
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
};

/** Decimals that show one tick (e.g. $0.01 → 2). */
export const priceDecimals = (m: { tickSize: number; baseLotsDecimals: number }) => Math.min(10, Math.max(0, Math.ceil(-Math.log10(tickUsd(m)) - 1e-9)));
