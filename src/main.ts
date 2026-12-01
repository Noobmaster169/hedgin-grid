import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { AccountReader, keepAccountRead } from "./account.js";
import { readAccount, readBook, readMark, readRawTx, readTop, resolveTraderId } from "./book.js";
import type { PerpMarket } from "./phoenix/types.js";
import { fetchFundingEvents, fetchMarks, fetchPhoenixMarkets } from "./phoenix/api.js";
import { phoenixTraderAddress } from "./phoenix/accounts.js";
import { ConfigError } from "./config.js";
import { type TxTag, createCtx, placeResult, txLogOf } from "./ctx.js";
import { type ChainDeps, GridManager } from "./manager.js";
import { cancelAllTx, marketCloseTx, marketOpenTx, openLimitTicks, placeLimitTx } from "./orders.js";
import { Alerts } from "./alerts.js";
import type { UsageSink } from "./meter.js";
import { AccountLocked, DatabaseUnreachable, openStore } from "./store/open.js";
import { EXIT, exitCodeFor, lockLostLine } from "./exitCode.js";
import type { Store } from "./store/store.js";
import { WriteQueue } from "./store/writeQueue.js";
import { LiveHub } from "./live.js";
import { type ApiSources, type BotState, alertList, apiDeps, botState } from "./api.js";
import { createServer } from "./server.js";
import { type FillStream, extractOurTakerFills, startFillStream } from "./stream.js";
import { signatureStatuses } from "./chain/send.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web", "dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

const stamp = (msg: string) => `${new Date().toISOString()} ${msg}`;
/** How long shutdown waits for the last writes before it exits anyway. */
const SHUTDOWN_MS = 5_000;

async function main() {
  // the meter writes to the store once it is open (nothing is written before `meter.load`)
  let db: Store | null = null;
  const store = (): Store => {
    if (!db) throw new Error("the store is not open yet");
    return db;
  };
  const usage: UsageSink = { add: async (rows) => store().addUsage(rows), since: async (ms) => store().usageSince(ms) };
  // nothing goes to the chain unless this process holds the vault's lock (and is not shutting down)
  let maySend = (): boolean => false;
  /** Log lines, RPC usage and transaction outcomes: written in order, off the engine's path; a failure is only logged. */
  const writes = new WriteQueue((msg) => console.error(stamp(msg)));
  // every send made for a grid is recorded in `order_tx` (nothing is sent before the store is open: maySend)
  const ctx = createCtx(join(ROOT, "config.json"), join(ROOT, ".env"), usage, () => maySend(), txLogOf(store, writes));
  const { meter, conn, config } = ctx;
  const trader = phoenixTraderAddress(ctx.vault);
  const vault = ctx.vault.toBase58();
  // migrate, the account's row and its lock: refused (exit 2) when another process trades this vault
  const opened = await openStore(config.databaseUrl, { vault, trader: trader.toBase58(), signer: ctx.signer.publicKey.toBase58() }, {
    log: (msg) => console.error(stamp(msg)),
    onLockGone: (e) => {
      // its orders stay on the book: the next process to hold the lock picks the grids up (the supervisor starts one)
      console.error(stamp(lockLostLine(vault, e)));
      process.exit(EXIT.lockLost);
    },
  });
  db = opened.store;
  const { accountId } = opened;
  let stopping = false;
  maySend = () => !stopping && opened.held();
  await meter.load();
  // the market list is Phoenix's API (not Triton, not the live loop): read at startup, refreshed hourly
  let markets = await fetchPhoenixMarkets();
  // a grid row refers to its market's row
  await store().upsertMarkets(markets, Date.now());
  const ex = await ctx.exchange();
  await ctx.ix();
  /** Every Phoenix orderbook, followed or not (a transaction touching two delivers no fill): rebuilt only with the list. */
  let orderbooks: ReadonlySet<string> = new Set(markets.map((m) => m.marketPubkey));
  const refreshMarkets = async () => {
    try {
      const next = await fetchPhoenixMarkets();
      await store().upsertMarkets(next, Date.now());
      markets = next;
      orderbooks = new Set(next.map((m) => m.marketPubkey));
    } catch (e) {
      console.error(stamp(`market list refresh failed (the old list stays): ${e instanceof Error ? e.message : String(e)}`));
    }
  };
  /** Shown in red under the page's header: a halt, a long stream outage, missed fills, a failed close. */
  const alerts = new Alerts(store(), accountId, (msg) => console.error(stamp(msg)));
  await alerts.load();
  // set before anything can call it: the hub pushes only once the server has a page subscribed
  let manager: GridManager | null = null;
  let api: ApiSources | null = null;
  const snapshot = (): BotState | null => (api ? botState(api) : null);
  /** Every open page gets the full state pushed on each change (server-sent events, see /api/events). */
  const hub: LiveHub = new LiveHub({ snapshot, now: Date.now, log: (m) => console.error(stamp(m)) });
  /** One settled trader read, every market's position in it, shared by every grid. */
  const account = new AccountReader((minSlot) => meter.withPurpose("position", () => readAccount(conn, trader, ex, ctx.signer.publicKey, minSlot)));

  /** What reaches the chain for one market's grid; Ctx.send is called only here (place, cancel all, close). */
  const engineDeps = (symbol: string, gridId: () => number | null, marketOf: () => PerpMarket): ChainDeps => {
    const own = (s: string) => {
      if (s !== symbol) throw new Error(`the ${symbol} grid's deps were asked about ${s}`);
      return marketOf();
    };
    const book = () => new PublicKey(marketOf().marketPubkey);
    // a send before the grid has a row (Start's cancel-all, before its first save; a close with no grid)
    // has no grid to be recorded against: it is sent unrecorded (`order_tx.grid_id` refers to a grid row)
    const tag = (kind: TxTag["kind"], levels: number[] = []): TxTag | null => {
      const id = gridId();
      return id === null ? null : { gridId: id, kind, levels };
    };
    return {
      now: Date.now,
      market: async (s) => own(s),
      // every call is counted against its market (a send's own purpose comes from its label)
      mark: (s) => meter.withPurpose("startup", () => readMark(conn, ex, own(s)), symbol),
      place: (actions, opts) => meter.withPurpose("place-order", async () => placeResult(await ctx.send(await placeLimitTx(await ctx.ix(), ex, marketOf(), actions, opts), tag("place", actions.map((a) => a.level)))), symbol),
      resolveTraderId: (s, sig) => meter.withPurpose("startup", () => (own(s), resolveTraderId(conn, sig, trader, book())), symbol),
      cancelAll: (s) =>
        meter.withPurpose(
          "cancel",
          async () => {
            const out = await ctx.send(await cancelAllTx(await ctx.ix(), ex, own(s)), tag("cancel"));
            if (out.kind !== "confirmed") throw new Error(`cancel all failed: ${out.kind === "failed" ? out.error : out.kind}`);
            return out.slot;
          },
          symbol,
        ),
      closeMarket: (s, side, lots) =>
        meter.withPurpose(
          "close",
          async () => {
            const m = own(s);
            const top = await readTop(conn, book());
            const out = await ctx.send(await marketCloseTx(await ctx.ix(), ex, m, side, lots, top), tag("close"));
            if (out.kind === "confirmed") return { ok: true as const, signature: out.signature, slot: out.slot };
            return out.kind === "failed" ? { ok: false as const, error: out.error, mayLand: out.mayLand === true } : { ok: false as const, error: "simulated only (dry run): nothing was sent" };
          },
          symbol,
        ),
      openMarket: (s, side, lots) =>
        meter.withPurpose(
          "place-order",
          async () => {
            const m = own(s);
            let top: { bidTicks: number; askTicks: number };
            try {
              top = await readTop(conn, book());
            } catch (e) {
              return { ok: false as const, error: `the book could not be read for the opening order (${e instanceof Error ? e.message : String(e)}): nothing was sent` };
            }
            const limitTicks = openLimitTicks(side, top, config.openMaxTicks);
            if (limitTicks === null) return { ok: false as const, error: "the opening order has no price to sell at: nothing was sent" };
            const out = await ctx.send(await marketOpenTx(await ctx.ix(), ex, m, side, lots, limitTicks), tag("open"));
            if (out.kind === "confirmed") return { ok: true as const, signature: out.signature, slot: out.slot, limitTicks };
            return out.kind === "failed" ? { ok: false as const, error: out.error, mayLand: out.mayLand === true, limitTicks } : { ok: false as const, error: "simulated only (dry run): nothing was sent", limitTicks };
          },
          symbol,
        ),
      openMaxTicks: config.openMaxTicks,
      // one getTransaction per close (the stream is already off once the grid stops), retried while the node catches up
      takerFill: (s, sig) =>
        meter.withPurpose(
          "close",
          async () => {
            own(s);
            for (let i = 0; i < 3; i++) {
              const raw = await readRawTx(conn, sig);
              if (raw) {
                const fills = extractOurTakerFills(raw, trader.toBase58());
                return fills.length ? { side: fills[0]!.side, lots: fills.reduce((a, f) => a + f.lots, 0), quoteUsd: fills.reduce((a, f) => a + f.quoteUsd, 0), feeUsd: fills.reduce((a, f) => a + f.feeUsd, 0) } : null;
              }
              await new Promise((r) => setTimeout(r, 1_000));
            }
            return null;
          },
          symbol,
        ),
      readBook: (s, id, minSlot) => meter.withPurpose("book-check", () => (own(s), readBook(conn, book(), id, minSlot)), symbol),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      placePerTx: config.ordersPerTx,
    };
  };

  // one stream for the life of the service, on the markets of the manager's running and halted grids
  const stream: FillStream = startFillStream({
    url: config.grpcUrl,
    token: config.grpcToken,
    ourTrader: trader.toBase58(),
    orderbooks: () => orderbooks,
    meter,
    // a fill or trade reaches only its own market's grid
    onFill: (s, f) => manager?.routeFill(s, f),
    onTrades: (s, t) => manager?.routeTrades(s, t),
    // a transaction that touched a followed book and another delivers no fill: each market's book check finds them
    onAmbiguous: (symbols, sig) => {
      console.error(stamp(`fill stream: transaction ${sig} touched the orderbooks of ${symbols.join(", ")} and another; its fills are left to a book check`));
      manager?.ambiguous(symbols);
    },
    onBlock: (blockhash, height) => ctx.hot.noteBlock(blockhash, height),
    onStatus: (st) => manager?.setStreamStatus(st),
    onBlockTime: (slot, ms) => hub.setBlockTime(slot, ms),
    // on every connect, the first too: fills while the stream was not up are found at once
    onConnect: () => manager?.connected(),
    log: (msg) => console.log(stamp(msg)),
  });
  const grids = new GridManager({ store: store(), accountId, markets: () => markets, maxGrids: config.maxGrids, engineDeps, stream, account, hub, bookCheckMs: config.bookCheckSeconds * 1000, alerts, writes,
    // Phoenix's own funding history (its public API, not Triton): stored per market and hour, summed per grid
    fetchFunding: (since) => fetchFundingEvents(vault, since),
    // Phoenix's public mark prices, read only while a position is held on a market with no grid
    fetchMarks: () => fetchMarks(),
  });
  manager = grids;
  const sources: ApiSources = { manager: grids, store: store(), accountId, account, hub, alerts, vault, trader: trader.toBase58(), bookCheckSeconds: config.bookCheckSeconds, maxGrids: config.maxGrids, openMaxTicks: config.openMaxTicks };
  api = sources;
  // the account is read whether or not a grid runs (the page's Collateral, Set aside, Free): once now, then every
  // book check interval, each good read pushed; a failed first read is logged and startup goes on
  const accountReads = keepAccountRead(account, config.bookCheckSeconds * 1000, () => hub.changed(), (m) => console.error(stamp(m)));
  await accountReads.first;
  // transactions a previous process sent and never saw settle: looked up before any grid's first check
  await grids.settleOpenTxs((sigs) => meter.withPurpose("startup", () => signatureStatuses(conn, sigs)));
  await grids.resumeAll();
  /** Stopped first on shutdown. */
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => void) => void timers.push(setInterval(fn, ms));
  every(3_600_000, () => void refreshMarkets());
  // finished minutes of RPC usage, once a minute (a failed write is retried the next minute)
  const flush = (final = false) => writes.push("RPC usage", () => meter.flush(final));
  every(60_000, () => flush());
  // a stream outage becomes an alert after 2 minutes: push when the list changes, with no change to trigger it
  let alertIds = "";
  every(15_000, () => {
    const ids = alertList(sources).map((a) => a.id).join(",");
    if (ids !== alertIds) hub.changed();
    alertIds = ids;
  });
  // the page's "RPC ~$x/mo" figure, refreshed once a minute and pushed (no page polling)
  const projectRpc = () => hub.setRpcProjected(meter.report("24h").projected30dUsd);
  projectRpc();
  every(60_000, projectRpc);

  const server = createServer({
    ...apiDeps(sources),
    subscribe: (push) => hub.subscribe(push),
    markets: () =>
      markets.filter((m) => m.active).map((m) => ({ symbol: m.symbol, tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals, makerFee: m.makerFee, takerFee: m.takerFee, maxLeverage: m.maxLeverage, name: m.name, logoUri: m.logoUri, assetClass: m.assetClass, maintenanceFraction: m.maintenanceFraction })),
    rpcUsage: (range, symbol) => meter.report(range, symbol),
    page: (p) => {
      const file = join(WEB, p);
      return file.startsWith(WEB) && existsSync(file) ? { type: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) } : null;
    },
  });
  server.listen(config.port, "127.0.0.1", () => console.log(`perps-grid on http://127.0.0.1:${config.port} (RPC usage: /#rpc)`));

  // the last RPC usage and log lines, then the lock (the pool waits for its connection), then the pool.
  // Orders stay on the book. A second signal, or a database that does not answer, exits at once
  const shutdown = () => {
    if (stopping) process.exit(EXIT.stopped);
    // nothing more is sent from here on: no timer, no stream, no send, before the lock is let go
    stopping = true;
    for (const t of timers) clearInterval(t);
    accountReads.stop();
    grids.close();
    stream.close();
    flush(true);
    const done = writes.idle().then(() => opened.close());
    void Promise.race([done, new Promise((r) => setTimeout(r, SHUTDOWN_MS))])
      .catch((e) => console.error(stamp(`shutdown: ${e instanceof Error ? e.message : String(e)}`)))
      .finally(() => process.exit(EXIT.stopped));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// 2: a restart cannot fix it (scripts/supervise.sh stops); 3: the database was unreachable (it tries again); 1: anything else
main().catch((e) => {
  const known = e instanceof ConfigError || e instanceof AccountLocked || e instanceof DatabaseUnreachable;
  console.error(stamp(known ? e.message : String(e instanceof Error ? (e.stack ?? e.message) : e)));
  process.exit(exitCodeFor(e));
});
