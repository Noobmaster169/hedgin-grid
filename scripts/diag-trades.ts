// Diagnostic (read-only): record SOL's trades from both feeds the Trades panel merges, then compare them per
// transaction. Feed A = Dragon's Mouth through the bot's own decoder (extractMarketTrades, block times from
// blocksMeta); feed B = Phoenix's public `fills` websocket. Sends nothing.
//   npx tsx scripts/diag-trades.ts [seconds=300] [symbol=SOL] [orderbook=71Si…]
import Client, { CommitmentLevel, type SubscribeUpdate } from "@triton-one/yellowstone-grpc";
import { readEnvFile } from "../src/copied/env.js";
import { loadConfig } from "../src/config.js";
import { type MarketTrade, extractMarketTrades, fromYellowstone } from "../src/stream.js";

const secs = Number(process.argv[2] ?? 300);
const symbol = process.argv[3] ?? "SOL";
const book = process.argv[4] ?? "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
const GRACE_MS = 60_000; // Phoenix's feed may trail the chain; keep listening after the window
const config = loadConfig("config.json", readEnvFile(".env", process.env));

const ours = "none"; // no trader is "ours" here: only the trades matter
const triton = new Map<string, MarketTrade[]>(); // signature → trades (one per taker side)
const blockTimes = new Map<number, number>();
const phoenix = new Map<string, { side: string; size: number; price: number; t: number }[]>();
const started = Date.now();

const ClientCtor = ((Client as unknown as { default?: unknown }).default ?? Client) as typeof Client.default;
const client = new ClientCtor(config.grpcUrl, config.grpcToken, undefined);
await client.connect();
const req = { accounts: {}, slots: {}, transactions: { d: { vote: false, failed: false, accountInclude: [book], accountExclude: [], accountRequired: [] } }, transactionsStatus: {}, blocks: {}, blocksMeta: { time: {} }, entry: {}, accountsDataSlice: [], commitment: CommitmentLevel.CONFIRMED };
const stream = await client.subscribe(req as never);
stream.on("data", (u: SubscribeUpdate) => {
  if (u.blockMeta?.blockTime) blockTimes.set(Number(u.blockMeta.slot), Number(u.blockMeta.blockTime.timestamp) * 1000);
  if (!u.transaction || Date.now() - started > secs * 1000) return;
  const raw = fromYellowstone(u.transaction);
  if (!raw) return;
  const t = extractMarketTrades(raw, ours);
  if (t.length) triton.set(raw.signature, t);
});

const ws = new WebSocket("wss://perp-api.phoenix.trade/v1/ws");
ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", subscription: { channel: "fills", marketSymbol: symbol } }));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data as string);
  if (m.channel !== "fills" || m.symbol !== symbol) return;
  for (const f of m.fills as { baseQty: string; price: string; timestamp: string; transactionSignature: string }[]) {
    const rows = phoenix.get(f.transactionSignature) ?? [];
    rows.push({ side: Number(f.baseQty) < 0 ? "sell" : "buy", size: Math.abs(Number(f.baseQty)), price: Number(f.price), t: Date.parse(f.timestamp) });
    phoenix.set(f.transactionSignature, rows);
  }
};

await new Promise((r) => setTimeout(r, secs * 1000 + GRACE_MS));
stream.cancel?.();
ws.close();

// SOL: tick $0.01 (tickSize 100, 2 base-lot decimals), 1 lot = 0.01 SOL
const TICK = 0.01;
const LOT = 0.01;
const inWindow = (t: number) => t >= started && t <= started + secs * 1000;
const phoenixSigs = [...phoenix.entries()];
const report = {
  seconds: secs,
  tritonTxs: triton.size,
  phoenixTxs: phoenix.size,
  both: 0,
  onlyTriton: [] as string[],
  onlyPhoenix: [] as string[],
  tritonBothSides: [] as string[],
  phoenixMultiRows: [] as { sig: string; rows: unknown }[],
  sideMismatch: [] as unknown[],
  sizeMismatch: [] as unknown[],
  priceDiffs: [] as number[],
  blockVsPhoenixMs: [] as number[],
  tritonMissingBlockTime: 0,
};
for (const [sig, trades] of triton) {
  if (trades.length > 1) report.tritonBothSides.push(sig);
  const p = phoenix.get(sig);
  if (!p) {
    report.onlyTriton.push(sig);
    continue;
  }
  report.both++;
  for (const t of trades) {
    const match = p.find((r) => r.side === t.takerSide);
    if (!match) {
      report.sideMismatch.push({ sig, triton: trades.map((x) => x.takerSide), phoenix: p.map((x) => x.side) });
      continue;
    }
    if (Math.abs(match.size - t.lots * LOT) > 1e-9) report.sizeMismatch.push({ sig, side: t.takerSide, triton: t.lots * LOT, phoenix: match.size });
    report.priceDiffs.push(Math.abs(match.price - t.priceTicks * TICK));
    const bt = blockTimes.get(t.slot);
    if (bt === undefined) report.tritonMissingBlockTime++;
    else report.blockVsPhoenixMs.push(match.t - bt);
  }
}
for (const [sig, rows] of phoenixSigs) {
  if (rows.length > 1) report.phoenixMultiRows.push({ sig, rows });
  if (!triton.has(sig) && rows.some((r) => inWindow(r.t))) report.onlyPhoenix.push(sig);
}
const stats = (xs: number[]) => (xs.length ? { n: xs.length, max: Math.max(...xs), min: Math.min(...xs) } : { n: 0 });
console.log(JSON.stringify({ ...report, priceDiffs: stats(report.priceDiffs), blockVsPhoenixMs: stats(report.blockVsPhoenixMs) }, null, 1));
process.exit(0);
