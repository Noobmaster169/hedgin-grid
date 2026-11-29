import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ConfigError } from "../config.js";
import { createCtx } from "../ctx.js";
import { gridPnl, usdPerTick } from "../grid.js";
import { readGridFile } from "../gridFile.js";
import { fetchMark, fetchPhoenixMarkets } from "../phoenix/api.js";
import { phoenixTraderAddress } from "../phoenix/accounts.js";
import type { PerpMarket } from "../phoenix/types.js";
import { ImportRefused, importJson } from "./import.js";
import { AccountLocked, DatabaseUnreachable, openStore } from "./open.js";
import { runReset } from "./reset.js";

/**
 * `npm run import-json`: the one-off move of the previous version's `data/grid.json` and
 * `data/rpc-usage.jsonl` into the database, with no bot running. It only reads the two files. It takes the
 * vault's lock as the service does, so it refuses while a bot of this version runs; it refuses while
 * anything answers on the page's port (the old bot); and it refuses when the account already has a grid
 * row. Exit codes: 0 done, 2 refused, 1 failed.
 *
 * `--reset` prints what an earlier import (and the new bot) stored for the vault's account; `--reset
 * --yes-delete` deletes it, so the import can run again after a rollback (see `reset.ts`). Same refusals.
 */
export async function runImportCli(root: string, args: string[] = [], out: (line: string) => void = console.log): Promise<number> {
  const unknown = args.filter((a) => a !== "--reset" && a !== "--yes-delete");
  if (unknown.length) throw new ImportRefused(`unknown argument ${unknown.join(" ")} (use --reset, then --reset --yes-delete)`);
  const reset = args.includes("--reset");
  if (args.includes("--yes-delete") && !reset) throw new ImportRefused("--yes-delete goes with --reset");
  // the meter of this context is never written (no usage of its own is recorded), and nothing can be sent
  const ctx = createCtx(join(root, "config.json"), join(root, ".env"), { add: async () => undefined, since: async () => [] }, () => false);
  const { config } = ctx;
  const vault = ctx.vault.toBase58();
  const page = `http://127.0.0.1:${config.port}/api/state`;
  if (await answers(page)) throw new ImportRefused(`something answers on ${page}: stop the running bot first (its orders stay on the book)`);
  const account = { vault, trader: phoenixTraderAddress(ctx.vault).toBase58(), signer: ctx.signer.publicKey.toBase58() };
  if (reset) {
    await runReset(config.databaseUrl, account, { yes: args.includes("--yes-delete"), out });
    return 0;
  }
  const dataDir = resolve(root, config.dataDir);
  const gridPath = join(dataDir, "grid.json");
  const usagePath = join(dataDir, "rpc-usage.jsonl");
  const grid = readGridFile(gridPath)?.state ?? null;
  const usageLines = existsSync(usagePath) ? readFileSync(usagePath, "utf8").split("\n") : [];
  out(`read ${gridPath}: ${grid ? `a ${grid.status} ${grid.config.symbol} grid` : "no grid"}`);
  out(`read ${usagePath}: ${existsSync(usagePath) ? `${usageLines.filter((l) => l.trim()).length} lines` : "no file"}`);

  let market: PerpMarket | null = null;
  let markUsd = Number.NaN;
  let markTicks = Number.NaN;
  if (grid) {
    // Phoenix's public API, as the service reads it at startup
    let markets: PerpMarket[];
    try {
      markets = await fetchPhoenixMarkets();
      market = markets.find((m) => m.symbol === grid.config.symbol) ?? null;
      if (market) markUsd = await fetchMark(market.symbol);
    } catch (e) {
      throw new ImportRefused(`cannot read Phoenix's market data: ${e instanceof Error ? e.message : String(e)}; nothing was written`);
    }
    if (!market) throw new ImportRefused(`Phoenix does not list the market ${grid.config.symbol}; nothing was written`);
    markTicks = markUsd / usdPerTick(market);
  }

  const opened = await openStore(config.databaseUrl, account, {
    log: (msg) => out(msg),
    onLockGone: (e) => {
      out(`lost the lock on vault ${vault} during the import (${e.message}); check the database before starting the bot`);
      process.exit(1);
    },
  });
  try {
    const r = await importJson(opened.store, { accountId: opened.accountId, grid, usageLines, market, markTicks, now: Date.now() });
    if (r.gridId !== null && grid) {
      const g = (await opened.store.getGrid(r.gridId))!.state;
      const lots = (n: number) => `${n / 10 ** g.market.baseLotsDecimals} ${g.config.symbol}`;
      const usd = (n: number) => `$${n.toFixed(2)}`;
      const pnl = gridPnl(g, markTicks);
      out(`imported grid ${r.gridId}: ${g.config.symbol} ${g.status}, ${g.config.lower}–${g.config.upper} in ${g.config.levels} levels, empty level ${g.e} (started at ${g.e0}), trader id ${g.traderId}`);
      out(`  ${Object.keys(g.resting).length} resting orders, grid position ${lots(pnl.positionLots)}, ${g.roundTrips} round trips, ${r.fills} fill records`);
      out(`  grid profit ${usd(pnl.matchedUsd)}, fees ${usd(pnl.feesUsd)}, funding ${usd(pnl.fundingUsd)}, floating ${usd(pnl.floatingUsd)} at the mark below`);
      if (r.budget) {
        const m = r.budget.margin;
        const price = (n: number | null) => (n === null ? "none" : usd(n));
        out(`  margin budget ASSUMED ${usd(r.budget.budgetUsd)}: twice the grid's initial margin at the mark ${usd(markUsd)} (Phoenix's stats/latest mark price, ${Math.round(markTicks * 1e6) / 1e6} ticks)`);
        out(`    initial margin ${usd(m.initialMarginUsd)}, budget left ${usd(m.budgetLeftUsd)}, budget liquidation prices ${price(m.liqDown)} (down) / ${price(m.liqUp)} (up)`);
      } else {
        out(`  margin budget ${usd(g.config.marginBudgetUsd ?? 0)} (from the file)`);
      }
    } else {
      out("no grid imported");
    }
    out(`RPC usage: ${r.usageMinutes} minutes, ${r.usageRows} rows written, ${r.skippedLines} lines skipped (unreadable)`);
    if (r.usageError) {
      out(`RPC usage import FAILED after ${r.usageRows} rows: ${r.usageError}. The grid is imported; the usage history is incomplete (the bot runs without it).`);
      return 1;
    }
    out("done. grid.json and rpc-usage.jsonl were only read; nothing in data/ changed.");
    return 0;
  } finally {
    await opened.close();
  }
}

/** True when an HTTP server answers at `url` within 2 s. */
async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

/** Run as `node dist/store/importCli.js` (`npm run import-json`) or through `scripts/import-json.ts`. */
export async function main(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  let code: number;
  try {
    code = await runImportCli(root, process.argv.slice(2));
  } catch (e) {
    const refused = e instanceof ImportRefused || e instanceof ConfigError || e instanceof AccountLocked || e instanceof DatabaseUnreachable;
    console.error(refused ? `import refused: ${e.message}` : e);
    code = refused ? 2 : 1;
  }
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
