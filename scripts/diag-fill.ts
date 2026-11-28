// Diagnostic (read-only): decode one fill transaction with the bot's parser and print every maker fill in it.
//   npx tsx scripts/diag-fill.ts <signature> <ourTrader>
import { Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { readRawTx } from "../src/book.js";
import { readEnvFile } from "../src/copied/env.js";
import { loadConfig } from "../src/config.js";
import { extractOurFills, phoenixEvents } from "../src/stream.js";

const [sig, ours] = process.argv.slice(2);
const config = loadConfig("config.json", readEnvFile(".env", process.env));
const raw = await readRawTx(new Connection(config.rpcUrl, "confirmed"), sig!);
if (!raw) throw new Error("transaction not found");
const evs = phoenixEvents(raw);
console.log("events by tag:", Object.entries(evs.reduce<Record<number, number>>((a, e) => ((a[e[0]!] = (a[e[0]!] ?? 0) + 1), a), {})));
for (const e of evs.filter((x) => x[0] === 5)) console.log("tag5 maker", bs58.encode(e.subarray(34, 66)), "side", e[9], "px", e.readBigUInt64LE(10), "lots", e.readBigUInt64LE(18), "len", e.length);
console.log("our fills found:", extractOurFills(raw, ours!));
console.log("our trader appears in account keys:", raw.accountKeys.includes(ours!));
