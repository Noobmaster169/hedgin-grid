// Local page preview with no chain: the real Engine, Meter and server over an in-memory exchange.
// Fills arrive every 4 s at the level nearest a random-walking price. Never touches Solana.
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { Engine } from "../src/engine.js";
import type { GridState, OurOrder } from "../src/grid.js";
import { Meter } from "../src/meter.js";
import { createServer } from "../src/server.js";

const port = Number(process.argv[2] ?? 8799);
const meter = new Meter({ file: "/tmp/claude-0/-root-solana-solhedge-research-perps-grid/fcf04430-0b67-4479-aad9-a436d9ef50e0/scratchpad/dev-rpc-usage.jsonl", pricing: { perMillionCalls: 10, perGb: 0.08 } });
const market = { symbol: "SOL", assetId: 1, marketPubkey: "dev", tickSize: 100, baseLotsDecimals: 2, active: true } as never;
let book: OurOrder[] = [];
let position = 0;
let slot = 1;
let saved: GridState | null = null;
let n = 0;
const engine = new Engine({
  now: Date.now,
  market: async () => market,
  mark: async () => (meter.record("getAccountInfo", 1, 2_162_752, "startup"), 70.65),
  place: async (a) => (meter.record("sendTransaction", 1, 1_400, "place-order"), meter.record("getSignatureStatuses", 2, 600, "confirm"), book.push({ side: a.side, priceTicks: a.priceTicks, remainingLots: a.lots }), { ok: true as const, signature: `dev${++n}`, slot: ++slot }),
  resolveTraderId: async () => 7,
  cancelAll: async () => ((book = []), ++slot),
  readBook: async () => (meter.record("getAccountInfo", 1, 1_580_288, "book-check"), { orders: book.map((o) => ({ ...o })), midTicks: 7065, slot }),
  readPosition: async () => (meter.record("simulateTransaction", 1, 9_000, "position"), { positionLots: position, collateralUsd: 1240.5, slot }),
  save: (s) => void (saved = s),
  load: () => saved,
  log: (l) => console.log(l.msg),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});
let px = 7065;
setInterval(() => {
  meter.record("grpc:transactions", 12, 12 * 4_000, "stream");
  const g = engine.state().grid;
  if (g?.status !== "running") return;
  px += Math.round((Math.random() - 0.5) * 40);
  const hit = book.filter((o) => (o.side === "buy" ? o.priceTicks >= px : o.priceTicks <= px)).sort((a, b) => Math.abs(a.priceTicks - px) - Math.abs(b.priceTicks - px))[0];
  if (!hit) return;
  book = book.filter((o) => o !== hit);
  position += hit.side === "buy" ? hit.remainingLots : -hit.remainingLots;
  slot += 1;
  void engine.onFill({ seq: `devfill${slot}:0`, side: hit.side, priceTicks: hit.priceTicks, lots: hit.remainingLots, slot });
}, 4_000);
setInterval(() => void engine.check(), 20_000);
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
createServer({
  state: async () => ({ ...engine.state(), vault: "DevVau1t1111111111111111111111111111111111", trader: "dev", bookCheckSeconds: 20 }),
  start: (c) => engine.start(c),
  stop: () => engine.stop(),
  rpcUsage: (r) => meter.report(r),
  page: (p) => {
    const f = join("web", p);
    return existsSync(f) ? { type: TYPES[extname(f)] ?? "text/plain", body: readFileSync(f) } : null;
  },
}).listen(port, "127.0.0.1", () => console.log(`dev server on http://127.0.0.1:${port}`));
