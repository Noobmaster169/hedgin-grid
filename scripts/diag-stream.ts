// Diagnostic (read-only): subscribe to the SOL orderbook's transactions for N seconds and report how many
// Phoenix events and maker fills the bot's own parser finds in real Dragon's Mouth updates. Sends nothing.
//   npx tsx scripts/diag-stream.ts [seconds=60]
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import bs58 from "bs58";
import Client, { CommitmentLevel, type SubscribeUpdate } from "@triton-one/yellowstone-grpc";
import { readEnvFile } from "../src/copied/env.js";
import { loadConfig } from "../src/config.js";
import { phoenixEvents, fromYellowstone } from "../src/stream.js";

const secs = Number(process.argv[2] ?? 60);
const config = loadConfig("config.json", readEnvFile(".env", process.env));
const book = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
const ClientCtor = ((Client as unknown as { default?: unknown }).default ?? Client) as typeof Client.default;
const client = new ClientCtor(config.grpcUrl, config.grpcToken, undefined);
await client.connect();
const req = { accounts: {}, slots: {}, transactions: { d: { vote: false, failed: false, accountInclude: [book], accountExclude: [], accountRequired: [] } }, transactionsStatus: {}, blocks: {}, blocksMeta: {}, entry: {}, accountsDataSlice: [], commitment: CommitmentLevel.CONFIRMED };
const stream = await client.subscribe(req as never);
let updates = 0, mapped = 0, withInner = 0, withEvents = 0, fills = 0, sample: unknown = null;
const makers = new Map<string, number>();
stream.on("data", (u: SubscribeUpdate) => {
  if (!u.transaction) return;
  updates++;
  const raw = fromYellowstone(u.transaction);
  if (!raw) return;
  mapped++;
  if (raw.innerInstructions.length) withInner++;
  const evs = phoenixEvents(raw);
  if (evs.length) withEvents++;
  for (const e of evs) if (e[0] === 5 && e.length >= 78) { fills++; const m = bs58.encode(e.subarray(34, 66)); makers.set(m, (makers.get(m) ?? 0) + 1); }
  if (!sample && raw.innerInstructions.length) sample = { keys: raw.accountKeys.length, groups: raw.innerInstructions.length, firstIx: raw.innerInstructions[0]?.instructions[0] && { programIdIndex: raw.innerInstructions[0].instructions[0].programIdIndex, accounts: Array.from(raw.innerInstructions[0].instructions[0].accounts), dataType: Object.prototype.toString.call(raw.innerInstructions[0].instructions[0].data), dataLen: raw.innerInstructions[0].instructions[0].data.length } };
  if (!sample && updates === 1) writeFileSync(join("/tmp", "diag-first-update.json"), JSON.stringify(u, (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : typeof v === "bigint" ? String(v) : v), 1).slice(0, 20000));
});
await new Promise((r) => setTimeout(r, secs * 1000));
console.log({ seconds: secs, updates, mapped, withInnerInstructions: withInner, withPhoenixEvents: withEvents, makerFills: fills, topMakers: [...makers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5), sample });
stream.cancel?.();
process.exit(0);
