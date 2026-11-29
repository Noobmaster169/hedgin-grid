// Local terminal preview with no chain and no keys: the real GridManager, engines, Meter and server over an
// in-memory exchange of two markets (SOL and BTC), seeded from Phoenix's REAL market settings and marks so
// the fake grids sit on the real charts. Every 3 s each market's price takes a random step of its own; a
// resting order it crosses fills, so each market's grid moves independently of the other.
// Dev-only: POST /api/dev/halt { symbol } pushes a stray order into that market's fake book and runs a check (→ halted).
//   npx tsx scripts/dev-server.ts [port=8799]
import { existsSync, readFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { extname, join } from "node:path";
import { AccountReader, keepAccountRead } from "../src/account.js";
import { Alerts } from "../src/alerts.js";
import { type ApiSources, apiDeps, botState } from "../src/api.js";
import { type OurOrder, type Side, notionalUsd } from "../src/grid.js";
import { LiveHub } from "../src/live.js";
import { type ChainDeps, GridManager } from "../src/manager.js";
import { Meter } from "../src/meter.js";
import type { PerpMarket } from "../src/phoenix/types.js";
import { createServer } from "../src/server.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import type { Store } from "../src/store/store.js";
import { WriteQueue } from "../src/store/writeQueue.js";
import type { FillStream, MarketSub } from "../src/stream.js";

const port = Number(process.argv[2] ?? 8799);
const SYMBOLS = ["SOL", "BTC"];
const VAULT = "DevVau1t1111111111111111111111111111111111";
const API = "https://perp-api.phoenix.trade";
type Row = { symbol: string; assetId: number; marketPubkey: string; tickSize: number; baseLotsDecimals: number; makerFee: number; takerFee: number; leverageTiers?: { maxLeverage: number }[]; metadata?: { name?: string; logoUri?: string } };
const raw = (await (await fetch(`${API}/v1/view/exchange/markets`)).json()) as { markets?: unknown[] } | unknown[];
const rows = (Array.isArray(raw) ? raw : (raw.markets ?? [])) as Row[];
const stats = (await (await fetch(`${API}/v1/markets/stats/latest`)).json()) as { markets: { symbol: string; mark_price: number }[] };

/** One fake market: Phoenix's settings, our orders on its book, our position and its price (ticks). */
interface Fake { market: PerpMarket; tickUsd: number; book: OurOrder[]; position: number; virtualQuote: number; px: number; lastClose: { side: Side; lots: number; quoteUsd: number; feeUsd: number } | null }
/** The fake account's collateral: P&L realised at average cost lands here, as on Phoenix. */
let collateral = 5_000;
/** A trade of `lots` (+ buys) at `ticks`, booked as Phoenix does: adding moves the virtual quote, reducing realises at average cost. */
function trade(f: Fake, lots: number, ticks: number) {
  const usd = (n: number) => notionalUsd(f.market, ticks, n);
  let rest = lots;
  if (f.position !== 0 && Math.sign(rest) !== Math.sign(f.position)) {
    const closed = Math.min(Math.abs(rest), Math.abs(f.position));
    const share = f.virtualQuote * (closed / Math.abs(f.position));
    collateral += share + Math.sign(f.position) * usd(closed);
    f.virtualQuote -= share;
    f.position += Math.sign(rest) * closed;
    rest -= Math.sign(rest) * closed;
  }
  if (rest !== 0) {
    f.virtualQuote -= Math.sign(rest) * usd(Math.abs(rest));
    f.position += rest;
  }
}
const fakes = new Map<string, Fake>();
for (const symbol of SYMBOLS) {
  const r = rows.find((m) => m.symbol === symbol)!;
  const mark = stats.markets.find((m) => m.symbol === symbol)!.mark_price;
  const tickUsd = r.tickSize / 10 ** (6 - r.baseLotsDecimals);
  const market: PerpMarket = {
    symbol, assetId: r.assetId, marketPubkey: r.marketPubkey, splinePubkey: null, active: true, isolatedOnly: false, openInterestCapBase: 1e12,
    takerFee: r.takerFee, makerFee: r.makerFee, tickSize: r.tickSize, baseLotsDecimals: r.baseLotsDecimals,
    maxLeverage: Math.max(1, ...(r.leverageTiers ?? []).map((t) => t.maxLeverage)), maintenanceFraction: 0.02, assetClass: "crypto", name: r.metadata?.name ?? symbol, logoUri: r.metadata?.logoUri ?? null,
  };
  fakes.set(symbol, { market, tickUsd, book: [], position: 0, virtualQuote: 0, px: Math.round(mark / tickUsd), lastClose: null });
  console.log(`${symbol} mark ${mark}, tick $${tickUsd}, ${r.baseLotsDecimals} lot decimals`);
}
const markets = [...fakes.values()].map((f) => f.market);
/** Orders /api/dev/halt pushed: no trade fills them, so the next book check finds them and halts the grid. */
const strays = new Set<OurOrder>();
const fake = (s: string) => {
  const f = fakes.get(s);
  if (!f) throw new Error(`no fake market ${s}`);
  return f;
};

let slot = 1;
let n = 0;
// the grids, alerts and RPC usage are kept in the in-memory store, as the real service keeps them in Postgres
const store: Store = new MemoryStore();
await store.upsertMarkets(markets, Date.now());
const accountId = await store.ensureAccount({ vault: VAULT, trader: "dev", signer: "dev" });
const meter = new Meter({ sink: { add: (rows) => store.addUsage(rows), since: (ms) => store.usageSince(ms) }, pricing: { perMillionCalls: 10, perGb: 0.08 } });
setInterval(() => void meter.flush().catch((e) => console.error("could not write RPC usage:", e)), 60_000);
const writes = new WriteQueue((m) => console.error(m));
const alerts = new Alerts(store, accountId, (m) => console.error(m));

/** What reaches the fake chain for one market's grid (main's `engineDeps`, minus the chain). */
const engineDeps = (symbol: string): ChainDeps => {
  const f = fake(symbol);
  return {
    now: Date.now,
    market: async () => f.market,
    mark: async () => (meter.record("getAccountInfo", 1, 2_162_752, "startup", symbol), f.px * f.tickUsd),
    place: async (actions) => {
      meter.record("sendTransaction", 1, 1_400, "place-order", symbol);
      meter.record("getSignatureStatuses", 2, 600, "confirm", symbol);
      f.book.push(...actions.map((a) => ({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots })));
      return { ok: true as const, signature: `dev${++n}`, slot: ++slot };
    },
    resolveTraderId: async () => 7,
    cancelAll: async () => (meter.record("sendTransaction", 1, 1_200, "cancel", symbol), (f.book = []), ++slot),
    closeMarket: async (_s, side, lots) => {
      meter.record("sendTransaction", 1, 1_300, "close", symbol);
      trade(f, side === "buy" ? lots : -lots, f.px);
      const quoteUsd = (lots / 10 ** f.market.baseLotsDecimals) * f.px * f.tickUsd;
      f.lastClose = { side, lots, quoteUsd, feeUsd: quoteUsd * f.market.takerFee };
      return { ok: true as const, signature: `devclose${++n}`, slot: ++slot };
    },
    takerFill: async () => (meter.record("getTransaction", 1, 3_000, "close", symbol), f.lastClose),
    readBook: async () => (meter.record("getAccountInfo", 1, 1_580_288, "book-check", symbol), { orders: f.book.map((o) => ({ ...o })), midTicks: f.px, slot }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
};
/** One account read holds every fake market's position. */
const account = new AccountReader(async () => (meter.record("simulateTransaction", 1, 9_000, "position"), { slot, collateralUsd: collateral, positions: new Map([...fakes.values()].filter((f) => f.position !== 0).map((f) => [f.market.assetId, { lots: f.position, virtualQuoteUsd: f.virtualQuote }])) }));
/** The fake stream follows what the manager asks for; its "fills" come from the random walk below. */
let followed: MarketSub[] = [];
const stream: FillStream = { setMarkets: (m) => void (followed = m), close: () => undefined };

let sources: ApiSources | null = null;
const hub: LiveHub = new LiveHub({ snapshot: () => (sources ? { ...botState(sources), simulated: true } : null), now: Date.now });
const mgr = new GridManager({ store, accountId, markets: () => markets, maxGrids: 5, engineDeps: (s) => engineDeps(s), stream, account, hub, bookCheckMs: 20_000, alerts, writes });
mgr.setStreamStatus("live");
sources = { manager: mgr, store, accountId, account, hub, alerts, vault: VAULT, trader: "dev", bookCheckSeconds: 20, maxGrids: 5 };
hub.setRpcProjected(meter.report("24h").projected30dUsd);
// as main.ts: the account is read whether or not a grid runs
await keepAccountRead(account, 20_000, () => hub.changed(), (m) => console.error(m)).first;

/** One step of each followed market's random walk: a stranger's trade at the new price, and a fill of ours it crosses. */
setInterval(() => {
  for (const { symbol } of followed) {
    const g = mgr.live().find((x) => x.state.config.symbol === symbol)?.state;
    if (g?.status !== "running") continue;
    const f = fake(symbol);
    meter.record("grpc:transactions", 9, 9 * 4_000, "stream", symbol);
    const step = g.levelTicks[1]! - g.levelTicks[0]!;
    f.px += Math.round((Math.random() - 0.5) * step * 1.6);
    const hit = f.book.filter((o) => !strays.has(o) && (o.side === "buy" ? o.priceTicks >= f.px : o.priceTicks <= f.px)).sort((a, b) => Math.abs(a.priceTicks - f.px) - Math.abs(b.priceTicks - f.px))[0];
    slot += 1;
    // the fake chain's block lands now: its trades show their age from this moment
    hub.setBlockTime(slot, Date.now());
    // someone else's trade near the price: marks the P&L and reaches the stop prices, as the real stream's trades do
    mgr.routeTrades(symbol, [{ signature: `devtrade${++n}`, slot, takerSide: Math.random() < 0.5 ? "buy" : "sell", lots: 1 + Math.floor(Math.random() * 50), priceTicks: f.px, ours: false }]);
    if (!hit) continue;
    f.book = f.book.filter((o) => o !== hit);
    trade(f, hit.side === "buy" ? hit.remainingLots : -hit.remainingLots, hit.priceTicks);
    slot += 1;
    hub.setBlockTime(slot, Date.now());
    mgr.routeTrades(symbol, [{ signature: `devfill${slot}`, slot, takerSide: hit.side === "buy" ? "sell" : "buy", lots: hit.remainingLots, priceTicks: hit.priceTicks, ours: true }]);
    mgr.routeFill(symbol, { seq: `devfill${slot}:0`, side: hit.side, priceTicks: hit.priceTicks, lots: hit.remainingLots, slot, positionAfterLots: f.position });
  }
}, 3_000);

const WEB = join(process.cwd(), "web", "dist");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff": "font/woff", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const inner = createServer({
  ...apiDeps(sources),
  subscribe: (push) => hub.subscribe(push),
  markets: () => markets.map((m) => ({ symbol: m.symbol, tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals, makerFee: m.makerFee, takerFee: m.takerFee, maxLeverage: m.maxLeverage, name: m.name, logoUri: m.logoUri, assetClass: m.assetClass, maintenanceFraction: m.maintenanceFraction })),
  rpcUsage: (r, symbol) => meter.report(r, symbol),
  page: (p) => {
    const f = join(WEB, p);
    return f.startsWith(WEB) && existsSync(f) ? { type: TYPES[extname(f)] ?? "application/octet-stream", body: readFileSync(f) } : null;
  },
});
const handle = inner.listeners("request")[0] as Parameters<typeof httpServer>[1];
httpServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/dev/halt") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let symbol = "";
    try {
      symbol = String((JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { symbol?: unknown }).symbol ?? "").toUpperCase();
    } catch {
      // answered below
    }
    const g = mgr.live().find((x) => x.state.config.symbol === symbol)?.state;
    res.writeHead(g ? 200 : 404, { "content-type": "application/json" });
    if (!g) return res.end(JSON.stringify({ error: `no live grid on ${symbol || "(no symbol)"}` }));
    const stray = { side: "buy" as const, priceTicks: g.levelTicks.at(-1)!, remainingLots: g.sizeLots };
    strays.add(stray);
    fake(symbol).book.push(stray);
    // the market's own early check (a few seconds): the other market's grid is not touched
    mgr.ambiguous([symbol]);
    const status = () => mgr.live().find((x) => x.state.config.symbol === symbol)?.state.status ?? null;
    for (let i = 0; i < 40 && status() === "running"; i++) await new Promise((r) => setTimeout(r, 250));
    return res.end(JSON.stringify({ symbol, status: status() }));
  }
  handle!(req, res);
}).listen(port, "127.0.0.1", () => console.log(`dev terminal on http://127.0.0.1:${port}`));
