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
import { Meter } from "../src/meter.js";
import { createServer } from "../src/server.js";

const port = Number(process.argv[2] ?? 8799);
const API = "https://perp-api.phoenix.trade";
const raw = (await (await fetch(`${API}/v1/view/exchange/markets`)).json()) as { markets?: unknown[] } | unknown[];
const rows = (Array.isArray(raw) ? raw : (raw.markets ?? [])) as { symbol: string; assetId: number; marketPubkey: string; tickSize: number; baseLotsDecimals: number; makerFee: number; takerFee: number; leverageTiers?: { maxLeverage: number }[]; metadata?: { name?: string; logoUri?: string } }[];
const sol = rows.find((m) => m.symbol === "SOL")!;
const stats = (await (await fetch(`${API}/v1/markets/stats/latest`)).json()) as { markets: { symbol: string; mark_price: number }[] };
const mark0 = stats.markets.find((m) => m.symbol === "SOL")!.mark_price;
const tickUsd = sol.tickSize / 10 ** (6 - sol.baseLotsDecimals);
const market = { ...sol, active: true, maxLeverage: Math.max(1, ...(sol.leverageTiers ?? []).map((t) => t.maxLeverage)) } as never;
console.log(`SOL mark ${mark0}, tick $${tickUsd}, ${sol.baseLotsDecimals} lot decimals`);

const meter = new Meter({ file: "/tmp/claude-0/-root-solana-solhedge-research-perps-grid/fcf04430-0b67-4479-aad9-a436d9ef50e0/scratchpad/dev-rpc-usage.jsonl", pricing: { perMillionCalls: 10, perGb: 0.08 } });
let book: OurOrder[] = [];
let position = 0;
let slot = 1;
let saved: GridState | null = null;
let n = 0;
let px = Math.round(mark0 / tickUsd);
const engine = new Engine({
  now: Date.now,
  market: async () => market,
  mark: async () => (meter.record("getAccountInfo", 1, 2_162_752, "startup"), px * tickUsd),
  place: async (a) => (meter.record("sendTransaction", 1, 1_400, "place-order"), meter.record("getSignatureStatuses", 2, 600, "confirm"), book.push({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots }), { ok: true as const, signature: `dev${++n}`, slot: ++slot }),
  resolveTraderId: async () => 7,
  cancelAll: async () => (meter.record("sendTransaction", 1, 1_200, "cancel"), (book = []), ++slot),
  closeMarket: async (_s, side, lots) => {
    meter.record("sendTransaction", 1, 1_300, "close");
    position += side === "buy" ? lots : -lots;
    return { ok: true as const, signature: `devclose${++n}`, slot: ++slot };
  },
  readBook: async () => (meter.record("getAccountInfo", 1, 1_580_288, "book-check"), { orders: book.map((o) => ({ ...o })), midTicks: px, slot }),
  readPosition: async () => (meter.record("simulateTransaction", 1, 9_000, "position"), { positionLots: position, collateralUsd: 1240.5, slot }),
  save: (s) => void (saved = s),
  load: () => saved,
  log: (l) => console.log(l.msg),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});
setInterval(() => {
  meter.record("grpc:transactions", 9, 9 * 4_000, "stream");
  const g = engine.state().grid;
  if (g?.status !== "running") return;
  const step = g.levelTicks[1]! - g.levelTicks[0]!;
  px += Math.round((Math.random() - 0.5) * step * 1.6);
  const hit = book.filter((o) => (o.side === "buy" ? o.priceTicks >= px : o.priceTicks <= px)).sort((a, b) => Math.abs(a.priceTicks - px) - Math.abs(b.priceTicks - px))[0];
  if (!hit) return;
  book = book.filter((o) => o !== hit);
  position += hit.side === "buy" ? hit.remainingLots : -hit.remainingLots;
  slot += 1;
  void engine.onFill({ seq: `devfill${slot}:0`, side: hit.side, priceTicks: hit.priceTicks, lots: hit.remainingLots, slot });
}, 3_000);
setInterval(() => void engine.check(), 20_000);

const WEB = join(process.cwd(), "web", "dist");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff": "font/woff", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const inner = createServer({
  state: async () => ({ ...engine.state(), vault: "DevVau1t1111111111111111111111111111111111", trader: "dev", bookCheckSeconds: 20, simulated: true }),
  start: (c) => engine.start(c),
  stop: (o) => engine.stop(o),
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
