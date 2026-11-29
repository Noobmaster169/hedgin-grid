// Read-only: the running bot's margin figures beside Phoenix's own (see README, "Checking the bot's margin
// figures against Phoenix"). Reads the bot's /api/state and Phoenix's public trader view; sends nothing,
// holds no key, opens no connection to Solana.
//   npx tsx scripts/check-margin.ts [bot url, default http://127.0.0.1:<config.json port, else 8787>]
// Exit 0: every checked row within tolerance. 1: one is not (named). 2: either side could not be read.
import { existsSync, readFileSync } from "node:fs";
import { type CheckRow, compareWithPhoenix } from "../src/checkMargin.js";

const PHOENIX = "https://perp-api.phoenix.trade";
const TIMEOUT_MS = 15_000;

function defaultUrl(): string {
  let port = 8787;
  try {
    if (existsSync("config.json")) {
      const p = (JSON.parse(readFileSync("config.json", "utf8")) as { port?: unknown }).port;
      if (typeof p === "number" && Number.isInteger(p)) port = p;
    }
  } catch {
    // an unreadable config.json: the default port
  }
  return `http://127.0.0.1:${port}`;
}

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
}

function fail(why: string): never {
  console.error(`check-margin: ${why}`);
  process.exit(2);
}

const botUrl = (process.argv[2] ?? defaultUrl()).replace(/\/+$/, "");
let state: unknown;
try {
  state = await getJson(`${botUrl}/api/state`);
} catch (e) {
  fail(`cannot read the bot's state at ${botUrl}/api/state: ${e instanceof Error ? e.message : String(e)}`);
}
const trader = (state as { account?: { trader?: unknown } } | null)?.account?.trader;
if (typeof trader !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trader)) fail(`the bot's state has no trader account (account.trader)`);
let view: unknown;
try {
  view = await getJson(`${PHOENIX}/v1/view/trader/${trader}`);
} catch (e) {
  fail(`cannot read Phoenix's trader view for ${trader}: ${e instanceof Error ? e.message : String(e)}`);
}

const { rows, ok } = compareWithPhoenix(state, view);
const n = (v: number | null) => (v === null ? "--" : v.toFixed(4));
const pct = (v: number | null) => (v === null ? "--" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);
const verdict = (r: CheckRow) => (r.informational ? "info" : r.ok ? "ok" : "FAIL");
const width = Math.max(...rows.map((r) => r.what.length), 4);
console.log(`bot ${botUrl}, trader ${trader}, at ${new Date().toISOString()}`);
console.log(`${"".padEnd(width)}  ${"bot".padStart(14)}  ${"phoenix".padStart(14)}  ${"diff".padStart(9)}  result`);
for (const r of rows) {
  console.log(`${r.what.padEnd(width)}  ${n(r.bot).padStart(14)}  ${n(r.phoenix).padStart(14)}  ${pct(r.diffPct).padStart(9)}  ${verdict(r)}`);
  if (r.columns) console.log(`${"".padEnd(width)}    columns: ${r.columns[0]} | ${r.columns[1]}`);
  if (r.note) console.log(`${"".padEnd(width)}    ${r.note}`);
}
const failed = rows.filter((r) => !r.ok);
if (ok) console.log("\nok: every checked figure is within tolerance (collateral 0.5% or $0.05; equity and margins 3% or $0.50)");
else console.log(`\nFAIL: ${failed.map((r) => r.what).join(", ")} out of tolerance or missing. Do not change the formula to fit: find out why.`);
process.exit(ok ? 0 : 1);
