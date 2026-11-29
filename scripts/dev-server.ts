// Local terminal preview with no chain and no keys: the real Engine, Meter and server over an in-memory
// exchange, seeded from Phoenix's REAL market settings and mark so the fake grid sits on the real chart.
// Fills arrive every 3 s at the resting order nearest a random walk around the real mark.
// Dev-only: POST /api/dev/halt pushes a stray order into the fake book and runs a check (→ halted).
//   npx tsx scripts/dev-server.ts [port=8799]
import { existsSync, readFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { extname, join } from "node:path";
import { Engine } from "../src/engine.js";
import type { GridState, OurOrder } from "../src/grid.js";
import { Alerts } from "../src/alerts.js";
import { LiveHub } from "../src/live.js";
import { Meter } from "../src/meter.js";
import { createServer } from "../src/server.js";
import type { Store, SyncMarks } from "../src/store/store.js";
import { MemoryStore } from "../src/store/memoryStore.js";

const port = Number(process.argv[2] ?? 8799);
const API = "https://perp-api.phoenix.trade";
const raw = (await (await fetch(`${API}/v1/view/exchange/markets`)).json()) as { markets?: unknown[] } | unknown[];
const rows = (Array.isArray(raw) ? raw : (raw.markets ?? [])) as { symbol: string; assetId: number; marketPubkey: string; tickSize: number; baseLotsDecimals: number; makerFee: number; takerFee: number; leverageTiers?: { maxLeverage: number }[]; metadata?: { name?: string; logoUri?: string } }[];
const sol = rows.find((m) => m.symbol === "SOL")!;
const stats = (await (await fetch(`${API}/v1/markets/stats/latest`)).json()) as { markets: { symbol: string; mark_price: number }[] };
const mark0 = stats.markets.find((m) => m.symbol === "SOL")!.mark_price;
const tickUsd = sol.tickSize / 10 ** (6 - sol.baseLotsDecimals);
const market = { ...sol, active: true, maxLeverage: Math.max(1, ...(sol.leverageTiers ?? []).map((t) => t.maxLeverage)), maintenanceFraction: 0.02 } as never;
console.log(`SOL mark ${mark0}, tick $${tickUsd}, ${sol.baseLotsDecimals} lot decimals`);

let book: OurOrder[] = [];
let position = 0;
let slot = 1;
// the grid, alerts and RPC usage are kept in the in-memory store, as the real service keeps them in Postgres
const store: Store = new MemoryStore();
await store.upsertMarkets([market], Date.now());
const accountId = await store.ensureAccount({ vault: "DevVau1t1111111111111111111111111111111111", trader: "dev", signer: "dev" });
const meter = new Meter({ sink: { add: (rows) => store.addUsage(rows), since: (ms) => store.usageSince(ms) }, pricing: { perMillionCalls: 10, perGb: 0.08 } });
setInterval(() => void meter.flush().catch((e) => console.error("could not write RPC usage:", e)), 60_000);
/** The stored grid the engine is saving to: a new row for each Start (told apart by its startedAt). Nothing to load: the store starts empty. */
let row: { id: number; startedAt: number } | null = null;
const grids = {
  gridId: () => row?.id ?? null,
  save: async (s: GridState, sync: SyncMarks) => {
    if (row?.startedAt === s.startedAt) return store.saveGrid(row.id, s, sync);
    row = { id: await store.createGrid(accountId, s, sync), startedAt: s.startedAt };
  },
  load: async () => null,
};
let n = 0;
let lastClose: { side: "buy" | "sell"; lots: number; quoteUsd: number; feeUsd: number } | null = null;
let px = Math.round(mark0 / tickUsd);
const engine = new Engine({
  now: Date.now,
  market: async () => market,
  mark: async () => (meter.record("getAccountInfo", 1, 2_162_752, "startup"), px * tickUsd),
  place: async (actions) => (meter.record("sendTransaction", 1, 1_400, "place-order"), meter.record("getSignatureStatuses", 2, 600, "confirm"), book.push(...actions.map((a) => ({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots }))), { ok: true as const, signature: `dev${++n}`, slot: ++slot }),
  resolveTraderId: async () => 7,
  cancelAll: async () => (meter.record("sendTransaction", 1, 1_200, "cancel"), (book = []), ++slot),
  closeMarket: async (_s, side, lots) => {
    meter.record("sendTransaction", 1, 1_300, "close");
    position += side === "buy" ? lots : -lots;
    const quoteUsd = (lots / 10 ** sol.baseLotsDecimals) * px * tickUsd;
    lastClose = { side, lots, quoteUsd, feeUsd: quoteUsd * sol.takerFee };
    return { ok: true as const, signature: `devclose${++n}`, slot: ++slot };
  },
  takerFill: async () => (meter.record("getTransaction", 1, 3_000, "close"), lastClose),
  readBook: async () => (meter.record("getAccountInfo", 1, 1_580_288, "book-check"), { orders: book.map((o) => ({ ...o })), midTicks: px, slot }),
  readPosition: async () => (meter.record("simulateTransaction", 1, 9_000, "position"), { positionLots: position, collateralUsd: 1240.5, slot }),
  save: (s: GridState, sync) => grids.save(s, sync),
  load: () => grids.load(),
  log: (l) => console.log(`[${l.kind}] ${l.msg}`),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  requestCheck: () => void setTimeout(() => void engine.check(), 2_000),
  alert: (kind, message) => void alerts.raise(kind, message, Date.now(), grids.gridId() ?? undefined).then(() => hub.changed()),
  missedFills: (n) => void alerts.raise("missed-while-live", `The book check found ${n} fill(s) the fill stream did not report (simulation).`, Date.now(), grids.gridId() ?? undefined).then(() => hub.changed()),
  changed: () => hub.changed(),
});
const alerts = new Alerts(store, accountId, (m) => console.error(m));
const shownGrids = () => {
  const g = engine.state().grid;
  return g ? [{ id: grids.gridId() ?? 0, symbol: g.config.symbol, status: g.status, haltReason: g.haltReason }] : [];
};
const snapshot = (): object => ({ ...engine.state(), vault: "DevVau1t1111111111111111111111111111111111", trader: "dev", bookCheckSeconds: 20, simulated: true, live: hub.live(), alerts: alerts.list({ grids: shownGrids(), stream: hub.live().stream, streamSince: hub.live().streamSince, now: Date.now() }) });
const hub: LiveHub = new LiveHub({ snapshot, now: Date.now });
hub.setRpcProjected(meter.report("24h").projected30dUsd);
setInterval(() => {
  meter.record("grpc:transactions", 9, 9 * 4_000, "stream");
  const g = engine.state().grid;
  hub.setStream(g?.status === "running" ? "live" : "off");
  if (g?.status !== "running") return;
  const step = g.levelTicks[1]! - g.levelTicks[0]!;
  px += Math.round((Math.random() - 0.5) * step * 1.6);
  const hit = book.filter((o) => (o.side === "buy" ? o.priceTicks >= px : o.priceTicks <= px)).sort((a, b) => Math.abs(a.priceTicks - px) - Math.abs(b.priceTicks - px))[0];
  // the fake chain's block lands now: its trades show their age from this moment
  hub.setBlockTime(slot, Date.now());
  // someone else's trade near the price, so the trades list moves (a fake transaction signature)
  hub.addTrades("SOL", [{ signature: `devtrade${++n}`, slot, takerSide: Math.random() < 0.5 ? "buy" : "sell", lots: 1 + Math.floor(Math.random() * 50), priceTicks: px, ours: false }]);
  // marks the P&L and reaches the grid's stop prices, as the real stream's trades do
  engine.onPrice("SOL", px);
  if (!hit) return;
  book = book.filter((o) => o !== hit);
  position += hit.side === "buy" ? hit.remainingLots : -hit.remainingLots;
  slot += 1;
  hub.setBlockTime(slot, Date.now());
  hub.addTrades("SOL", [{ signature: `devfill${slot}`, slot, takerSide: hit.side === "buy" ? "sell" : "buy", lots: hit.remainingLots, priceTicks: hit.priceTicks, ours: true }]);
  void engine.onFill({ seq: `devfill${slot}:0`, side: hit.side, priceTicks: hit.priceTicks, lots: hit.remainingLots, slot, positionAfterLots: position });
}, 3_000);
setInterval(() => void engine.check(), 20_000);

const WEB = join(process.cwd(), "web", "dist");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff": "font/woff", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const inner = createServer({
  state: async () => snapshot(),
  subscribe: (push) => hub.subscribe(push),
  dismissAlert: async (id) => {
    const ok = await alerts.dismiss(id);
    if (ok) hub.changed();
    return ok;
  },
  start: (c) => engine.start(c),
  stop: async (o) => ({ status: 200, body: await engine.stop(o) }),
  markets: () => [{ symbol: "SOL", tickSize: sol.tickSize, baseLotsDecimals: sol.baseLotsDecimals, makerFee: sol.makerFee, takerFee: sol.takerFee, maxLeverage: (market as { maxLeverage: number }).maxLeverage, name: sol.metadata?.name, logoUri: sol.metadata?.logoUri, maintenanceFraction: 0.02 }],
  closePosition: async (s) => {
    const r = await engine.closePosition(s);
    return "status" in r ? { status: r.status, body: { error: r.error } } : { status: 200, body: r };
  },
  rpcUsage: (r) => meter.report(r),
  page: (p) => {
    const f = join(WEB, p);
    return f.startsWith(WEB) && existsSync(f) ? { type: TYPES[extname(f)] ?? "application/octet-stream", body: readFileSync(f) } : null;
  },
});
const handle = inner.listeners("request")[0] as Parameters<typeof httpServer>[1];
httpServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/dev/halt") {
    const g = engine.state().grid;
    if (g) book.push({ side: "buy", priceTicks: g.levelTicks.at(-1)!, remainingLots: g.sizeLots });
    await engine.check();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ status: engine.state().grid?.status ?? null }));
  }
  handle!(req, res);
}).listen(port, "127.0.0.1", () => console.log(`dev terminal on http://127.0.0.1:${port}`));
