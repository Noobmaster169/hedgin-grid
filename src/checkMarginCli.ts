import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type CheckRow, compareWithPhoenix } from "./checkMargin.js";
import { PHOENIX_API } from "./constants.js";

/**
 * `npm run check-margin [bot url]`: the running bot's margin figures beside Phoenix's own (see README, "Checking the
 * bot's margin figures against Phoenix"). Reads the bot's /api/state and Phoenix's public trader view; sends nothing,
 * holds no key, opens no connection to Solana. The default bot url is http://127.0.0.1:<config.json port, else 8787>.
 * Exit 0: every checked row within tolerance. 1: one is not (named). 2: either side could not be read.
 */
const TIMEOUT_MS = 15_000;

function defaultUrl(root: string): string {
  let port = 8787;
  try {
    const file = join(root, "config.json");
    if (existsSync(file)) {
      const p = (JSON.parse(readFileSync(file, "utf8")) as { port?: unknown }).port;
      if (typeof p === "number" && Number.isInteger(p)) port = p;
    }
  } catch {
    // an unreadable config.json: the default port
  }
  return `http://127.0.0.1:${port}`;
}

async function getJson(url: string, fetchFn: typeof fetch): Promise<unknown> {
  const r = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
}

const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Prints the comparison through `out` (a side it cannot read through `errOut`) and returns the exit code. `fetchFn` reads both sides (tests pass a fake). */
export async function runCheckMargin(botUrlArg: string | undefined, root: string, o: { out?: (line: string) => void; errOut?: (line: string) => void; fetchFn?: typeof fetch; now?: () => Date } = {}): Promise<number> {
  const out = o.out ?? console.log;
  const errOut = o.errOut ?? console.error;
  const fetchFn = o.fetchFn ?? fetch;
  const now = o.now ?? (() => new Date());
  const fail = (why: string) => (errOut(`check-margin: ${why}`), 2);
  const botUrl = (botUrlArg ?? defaultUrl(root)).replace(/\/+$/, "");
  let state: unknown;
  try {
    state = await getJson(`${botUrl}/api/state`, fetchFn);
  } catch (e) {
    return fail(`cannot read the bot's state at ${botUrl}/api/state: ${err(e)}`);
  }
  const trader = (state as { account?: { trader?: unknown } } | null)?.account?.trader;
  if (typeof trader !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trader)) return fail("the bot's state has no trader account (account.trader)");
  let view: unknown;
  try {
    view = await getJson(`${PHOENIX_API}/v1/view/trader/${trader}`, fetchFn);
  } catch (e) {
    return fail(`cannot read Phoenix's trader view for ${trader}: ${err(e)}`);
  }
  const { rows, ok } = compareWithPhoenix(state, view);
  const n = (v: number | null) => (v === null ? "--" : v.toFixed(4));
  const pct = (v: number | null) => (v === null ? "--" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);
  const verdict = (r: CheckRow) => (r.informational ? "info" : r.ok ? "ok" : "FAIL");
  const width = Math.max(...rows.map((r) => r.what.length), 4);
  out(`bot ${botUrl}, trader ${trader}, at ${now().toISOString()}`);
  out(`${"".padEnd(width)}  ${"bot".padStart(14)}  ${"phoenix".padStart(14)}  ${"diff".padStart(9)}  result`);
  for (const r of rows) {
    out(`${r.what.padEnd(width)}  ${n(r.bot).padStart(14)}  ${n(r.phoenix).padStart(14)}  ${pct(r.diffPct).padStart(9)}  ${verdict(r)}`);
    if (r.columns) out(`${"".padEnd(width)}    columns: ${r.columns[0]} | ${r.columns[1]}`);
    if (r.note) out(`${"".padEnd(width)}    ${r.note}`);
  }
  const failed = rows.filter((r) => !r.ok);
  if (ok) out("\nok: every checked figure is within tolerance (collateral 0.5% or $0.05; equity and margins 3% or $0.50)");
  else out(`\nFAIL: ${failed.map((r) => r.what).join(", ")} out of tolerance or missing. Do not change the formula to fit: find out why.`);
  return ok ? 0 : 1;
}

/** Run as `node dist/checkMarginCli.js` (`npm run check-margin`) or through `scripts/check-margin.ts`. */
export async function main(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  process.exit(await runCheckMargin(process.argv[2], root));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
