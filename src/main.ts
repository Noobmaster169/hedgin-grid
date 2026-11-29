import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { readBook, readMark, readPosition, readRawTx, readTop, resolveTraderId } from "./book.js";
import type { PerpMarket } from "./phoenix/types.js";
import { fetchFundingSince, fetchPhoenixMarkets } from "./phoenix/api.js";
import { phoenixTraderAddress } from "./phoenix/accounts.js";
import { ConfigError } from "./config.js";
import { createCtx } from "./ctx.js";
import { Engine, type EngineDeps } from "./engine.js";
import { cancelAllTx, marketCloseTx, placeLimitTx } from "./orders.js";
import { Alerts, type EventKind } from "./alerts.js";
import type { UsageSink } from "./meter.js";
import { engineStore } from "./store/engineStore.js";
import { AccountLocked, DatabaseUnreachable, openStore } from "./store/open.js";
import type { Store } from "./store/store.js";
import { WriteQueue } from "./store/writeQueue.js";
import { CheckScheduler, LiveHub } from "./live.js";
import { createServer } from "./server.js";
import { type FillStream, type StreamStatus, extractOurTakerFills, startFillStream } from "./stream.js";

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
  const ctx = createCtx(join(ROOT, "config.json"), join(ROOT, ".env"), usage, () => maySend());
  const { meter, conn, config } = ctx;
  const trader = phoenixTraderAddress(ctx.vault);
  const vault = ctx.vault.toBase58();
  // migrate, the account's row and its lock: refused (exit 2) when another process trades this vault
  const opened = await openStore(config.databaseUrl, { vault, trader: trader.toBase58(), signer: ctx.signer.publicKey.toBase58() }, {
    log: (msg) => console.error(stamp(msg)),
    onLockGone: (e) => {
      // its orders stay on the book: the next process to hold the lock picks the grid up
      console.error(stamp(`lost the lock on vault ${vault}: exiting so two processes never trade it (${e.message})`));
      process.exit(1);
    },
  });
  db = opened.store;
  const { accountId } = opened;
  let stopping = false;
  maySend = () => !stopping && opened.held();
  /** Log lines and RPC usage: written in order, off the engine's path; a failure is only logged. */
  const writes = new WriteQueue((msg) => console.error(stamp(msg)));
  await meter.load();
  // the market list is a one-off read of Phoenix's API at startup (not Triton, not the live loop)
  const markets = await fetchPhoenixMarkets();
  // a grid row refers to its market's row
  await store().upsertMarkets(markets, Date.now());
  const ex = await ctx.exchange();
  await ctx.ix();
  const marketOf = (symbol: string): PerpMarket => {
    const m = markets.find((x) => x.symbol === symbol);
    if (!m) throw new Error(`unknown market ${symbol}`);
    if (!m.active) throw new Error(`market ${symbol} is not active`);
    return m;
  };
  const book = (s: string) => new PublicKey(marketOf(s).marketPubkey);
  let engine: Engine;
  let stream: FillStream | null = null;
  const symbol = () => engine.state().grid?.config.symbol ?? "";
  /** The engine's saves and load on the store: it knows which grid row the one grid is. */
  const grids = engineStore(store(), accountId);
  /** Shown in red under the page's header: a halt, a long stream outage, missed fills, a failed close. */
  const alerts = new Alerts(store(), accountId, (msg) => console.error(stamp(msg)));
  await alerts.load();
  const raise = (kind: EventKind, message: string) => void alerts.raise(kind, message, Date.now(), grids.gridId() ?? undefined).then(() => hub.changed());
  const alertList = () => {
    const live = hub.live();
    const g = engine.state().grid;
    const shown = g ? [{ id: grids.gridId() ?? 0, symbol: g.config.symbol, status: g.status, haltReason: g.haltReason }] : [];
    return alerts.list({ grids: shown, stream: live.stream, streamSince: live.streamSince, now: Date.now() });
  };
  const snapshot = (): object => ({ ...engine.state(), vault: ctx.vault.toBase58(), trader: trader.toBase58(), bookCheckSeconds: config.bookCheckSeconds, live: hub.live(), alerts: alertList() });
  /** Every open page gets the full state pushed on each change (server-sent events, see /api/events). */
  const hub: LiveHub = new LiveHub({ snapshot, now: Date.now });
  /** Early book checks: after a failed place, or a fill whose position the grid can't explain. */
  const soon = new CheckScheduler(2_000, () => void engine.check().then(syncStream, (e) => console.error("book check failed:", e)));

  const deps: EngineDeps = {
    now: Date.now,
    market: async (s) => marketOf(s),
    // every call is counted against its market (a send's own purpose comes from its label)
    mark: (s) => meter.withPurpose("startup", () => readMark(conn, ex, marketOf(s)), s),
    place: (actions, opts) =>
      meter.withPurpose(
        "place-order",
        async () => {
          const req = await placeLimitTx(await ctx.ix(), ex, marketOf(symbol()), actions, opts);
          const out = await ctx.send(req);
          if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot };
          if (out.kind !== "failed") return { ok: false, error: "dry run", landed: "no" };
          // certain only for a failed simulation (never sent) or an error the chain itself reported
          const certain = !out.signature || (!out.mayLand && !/blockhash expired/.test(out.error));
          return { ok: false, error: out.error, ...(certain ? { landed: "no" as const } : {}) };
        },
        symbol(),
      ),
    resolveTraderId: (s, sig) => meter.withPurpose("startup", () => resolveTraderId(conn, sig, trader, book(s)), s),
    cancelAll: (s) =>
      meter.withPurpose(
        "cancel",
        async () => {
          const out = await ctx.send(await cancelAllTx(await ctx.ix(), ex, marketOf(s)));
          if (out.kind !== "confirmed") throw new Error(`cancel all failed: ${out.kind === "failed" ? out.error : out.kind}`);
          return out.slot;
        },
        s,
      ),
    closeMarket: (s, side, lots) =>
      meter.withPurpose(
        "close",
        async () => {
          const top = await readTop(conn, book(s));
          const out = await ctx.send(await marketCloseTx(await ctx.ix(), ex, marketOf(s), side, lots, top));
          if (out.kind === "confirmed") return { ok: true as const, signature: out.signature, slot: out.slot };
          return out.kind === "failed" ? { ok: false as const, error: out.error, mayLand: out.mayLand === true } : { ok: false as const, error: "simulated only (dry run): nothing was sent" };
        },
        s,
      ),
    // one getTransaction per close (the stream is already off once the grid stops), retried while the node catches up
    takerFill: (s, sig) =>
      meter.withPurpose("close", async () => {
        for (let i = 0; i < 3; i++) {
          const raw = await readRawTx(conn, sig);
          if (raw) {
            const fills = extractOurTakerFills(raw, trader.toBase58());
            return fills.length ? { side: fills[0]!.side, lots: fills.reduce((a, f) => a + f.lots, 0), quoteUsd: fills.reduce((a, f) => a + f.quoteUsd, 0), feeUsd: fills.reduce((a, f) => a + f.feeUsd, 0) } : null;
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        return null;
      }, s),
    readBook: (s, id, minSlot) => meter.withPurpose("book-check", () => readBook(conn, book(s), id, minSlot), s),
    readPosition: (s, minSlot) => meter.withPurpose("position", () => readPosition(conn, trader, ex, ctx.signer.publicKey, marketOf(s).assetId, minSlot), s),
    // one transaction per save: the grid row, its orders and its new fills
    save: grids.save,
    load: grids.load,
    log: (l) => {
      console.log(`${new Date(l.t).toISOString()} [${l.kind}] ${l.msg}`);
      // a line from before the first grid has no grid to belong to: stdout only
      const id = grids.gridId();
      if (id !== null) writes.push("a log line", () => store().addEvent(id, l.kind, l.msg, l.t));
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    requestCheck: () => soon.request(),
    alert: (kind, message) => raise(kind, message),
    // missed during an outage is expected; missed while the stream was live means it can't read some fills
    missedFills: (n, since) => {
      const live = hub.live();
      if (live.stream !== "live" || live.streamSince > since) return;
      raise("missed-while-live", `The book check found ${n} fill${n > 1 ? "s" : ""} the fill stream did not report, although it was live the whole time. Phoenix may have a fill format the bot can't read yet; the grid stays correct through book checks (up to 5 min late).`);
    },
    // Phoenix's own funding history (its public API, not Triton): what the market's position paid or received
    funding: (s, since) => fetchFundingSince(ctx.vault.toBase58(), s, since).catch(() => null),
    placePerTx: config.ordersPerTx,
    // a grid that just started running gets its stream at once, before its orders are even placed
    changed: () => {
      hub.changed();
      syncStream();
    },
  };
  engine = new Engine(deps);

  /**
   * The stream follows the grid's market exactly while it starts or runs, and no market otherwise (its
   * connection stays up for block updates). The page shows it `off` while it follows no grid.
   */
  let streamStatus: StreamStatus = "connecting";
  let streamMarket = "";
  function syncStream() {
    // shutting down: the stream stays closed
    if (stopping || !stream) return;
    const g = engine.state().grid;
    // from the moment a grid starts, before its trader id is known: fills that land while Start is still
    // placing orders wait in the engine's queue instead of being found by the first book check
    const want = g?.status === "starting" || g?.status === "running" ? g.config.symbol : "";
    if (want === streamMarket) return;
    streamMarket = want;
    stream.setMarkets(want ? [{ symbol: want, orderbook: marketOf(want).marketPubkey }] : []);
    hub.setStream(want ? streamStatus : "off");
    // as on a connect: anything that filled before the stream followed the market is found at once
    if (want) soon.request();
  }
  await engine.resume();
  // one stream for the life of the service, opened once the grid is loaded
  stream = startFillStream({
    url: config.grpcUrl,
    token: config.grpcToken,
    ourTrader: trader.toBase58(),
    // every Phoenix orderbook, followed or not: a transaction touching two of them delivers no fill
    orderbooks: () => new Set(markets.map((m) => m.marketPubkey)),
    meter,
    // a fill or trade of any market but the running grid's is not this grid's
    onFill: (s, f) => {
      if (s !== streamMarket) return;
      void engine.onFill(f).then(syncStream).catch((e) => console.error("fill handling failed:", e));
    },
    onTrades: (s, t) => {
      if (s !== streamMarket) return;
      hub.addTrades(s, t);
      // every trade marks the P&L and is checked against the grid's stop prices
      for (const x of t) engine.onPrice(s, x.priceTicks);
    },
    // a transaction that touched the followed book and another delivers no fill: the book check finds them
    onAmbiguous: (symbols, sig) => {
      if (!symbols.includes(streamMarket)) return;
      console.error(stamp(`fill stream: transaction ${sig} touched ${streamMarket}'s orderbook and another; its fills are left to a book check`));
      soon.request();
    },
    onBlock: (blockhash, height) => ctx.hot.noteBlock(blockhash, height),
    onStatus: (st) => {
      streamStatus = st;
      if (streamMarket) hub.setStream(st);
    },
    onBlockTime: (slot, ms) => hub.setBlockTime(slot, ms),
    // on every connect, the first too: fills between placing the orders and the stream coming up are found at once
    onConnect: () => void engine.check().then(syncStream).catch((e) => console.error("book check failed:", e)),
    log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
  });
  syncStream();
  /** Stopped first on shutdown. */
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => void) => void timers.push(setInterval(fn, ms));
  every(config.bookCheckSeconds * 1000, () => void engine.check().then(syncStream, (e) => console.error("book check failed:", e)));
  // finished minutes of RPC usage, once a minute (a failed write is retried the next minute)
  const flush = (final = false) => writes.push("RPC usage", () => meter.flush(final));
  every(60_000, () => flush());
  // a stream outage becomes an alert after 2 minutes: push when the list changes, with no change to trigger it
  let alertIds = "";
  every(15_000, () => {
    const ids = alertList().map((a) => a.id).join(",");
    if (ids !== alertIds) hub.changed();
    alertIds = ids;
  });
  // the page's "RPC ~$x/mo" figure, refreshed once a minute and pushed (no page polling)
  const projectRpc = () => hub.setRpcProjected(meter.report("24h").projected30dUsd);
  projectRpc();
  every(60_000, projectRpc);

  const server = createServer({
    state: async () => snapshot(),
    subscribe: (push) => hub.subscribe(push),
    dismissAlert: async (id) => {
      const ok = await alerts.dismiss(id);
      if (ok) hub.changed();
      return ok;
    },
    start: async (cfg) => {
      const r = await engine.start(cfg);
      syncStream();
      return r;
    },
    stop: async (opts) => {
      const r = await engine.stop(opts);
      syncStream();
      return r;
    },
    markets: () =>
      markets.filter((m) => m.active).map((m) => ({ symbol: m.symbol, tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals, makerFee: m.makerFee, takerFee: m.takerFee, maxLeverage: m.maxLeverage, name: m.name, logoUri: m.logoUri, assetClass: m.assetClass, maintenanceFraction: m.maintenanceFraction })),
    closePosition: async (symbol) => {
      if (!markets.some((m) => m.symbol === symbol)) return { status: 400, body: { error: `unknown market ${symbol}` } };
      const r = await engine.closePosition(symbol);
      return "status" in r ? { status: r.status, body: { error: r.error } } : "error" in r ? { status: 502, body: r } : { status: 200, body: r };
    },
    rpcUsage: (range) => meter.report(range),
    page: (p) => {
      const file = join(WEB, p);
      return file.startsWith(WEB) && existsSync(file) ? { type: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) } : null;
    },
  });
  server.listen(config.port, "127.0.0.1", () => console.log(`perps-grid on http://127.0.0.1:${config.port} (RPC usage: /#rpc)`));

  // the last RPC usage and log lines, then the lock (the pool waits for its connection), then the pool.
  // Orders stay on the book. A second signal, or a database that does not answer, exits at once
  const shutdown = () => {
    if (stopping) process.exit(0);
    // nothing more is sent from here on: no timer, no stream, no send, before the lock is let go
    stopping = true;
    for (const t of timers) clearInterval(t);
    stream?.close();
    stream = null;
    flush(true);
    const done = writes.idle().then(() => opened.close());
    void Promise.race([done, new Promise((r) => setTimeout(r, SHUTDOWN_MS))])
      .catch((e) => console.error(stamp(`shutdown: ${e instanceof Error ? e.message : String(e)}`)))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  const refused = e instanceof ConfigError || e instanceof AccountLocked || e instanceof DatabaseUnreachable;
  console.error(refused ? e.message : e);
  process.exit(refused ? 2 : 1);
});
