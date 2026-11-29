import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
import type { GridState } from "./grid.js";
import type { SyncMarks } from "./store/store.js";
import { cancelAllTx, marketCloseTx, placeLimitTx } from "./orders.js";
import { Alerts } from "./alerts.js";
import { CheckScheduler, LiveHub } from "./live.js";
import { createServer } from "./server.js";
import { type FillStream, extractOurTakerFills, startFillStream } from "./stream.js";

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

async function main() {
  const ctx = createCtx(join(ROOT, "config.json"), join(ROOT, ".env"));
  const { meter, conn, config } = ctx;
  meter.load();
  const gridFile = join(config.dataDir, "grid.json");
  const trader = phoenixTraderAddress(ctx.vault);
  // the market list is a one-off read of Phoenix's API at startup (not Triton, not the live loop)
  const markets = await fetchPhoenixMarkets();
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
  /** Shown in red under the page's header: a halt, a long stream outage, missed fills, a failed close. */
  const alerts = new Alerts();
  const alertList = () => {
    const live = hub.live();
    return alerts.list({ grid: engine.state().grid, stream: live.stream, streamSince: live.streamSince, now: Date.now() });
  };
  const snapshot = (): object => ({ ...engine.state(), vault: ctx.vault.toBase58(), trader: trader.toBase58(), bookCheckSeconds: config.bookCheckSeconds, live: hub.live(), alerts: alertList() });
  /** Every open page gets the full state pushed on each change (server-sent events, see /api/events). */
  const hub: LiveHub = new LiveHub({ snapshot, now: Date.now });
  /** Early book checks: after a failed place, or a fill whose position the grid can't explain. */
  const soon = new CheckScheduler(2_000, () => void engine.check().then(syncStream, (e) => console.error("book check failed:", e)));

  const deps: EngineDeps = {
    now: Date.now,
    market: async (s) => marketOf(s),
    mark: (s) => meter.withPurpose("startup", () => readMark(conn, ex, marketOf(s))),
    place: async (actions, opts) => {
      const req = await placeLimitTx(await ctx.ix(), ex, marketOf(symbol()), actions, opts);
      const out = await ctx.send(req);
      if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot };
      if (out.kind !== "failed") return { ok: false, error: "dry run", landed: "no" };
      // certain only for a failed simulation (never sent) or an error the chain itself reported
      const certain = !out.signature || (!out.mayLand && !/blockhash expired/.test(out.error));
      return { ok: false, error: out.error, ...(certain ? { landed: "no" as const } : {}) };
    },
    resolveTraderId: (s, sig) => meter.withPurpose("startup", () => resolveTraderId(conn, sig, trader, book(s))),
    cancelAll: async (s) => {
      const out = await ctx.send(await cancelAllTx(await ctx.ix(), ex, marketOf(s)));
      if (out.kind !== "confirmed") throw new Error(`cancel all failed: ${out.kind === "failed" ? out.error : out.kind}`);
      return out.slot;
    },
    closeMarket: async (s, side, lots) => {
      const top = await meter.withPurpose("close", () => readTop(conn, book(s)));
      const out = await ctx.send(await marketCloseTx(await ctx.ix(), ex, marketOf(s), side, lots, top));
      if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot };
      return out.kind === "failed" ? { ok: false, error: out.error, mayLand: out.mayLand === true } : { ok: false, error: "simulated only (dry run): nothing was sent" };
    },
    // one getTransaction per close (the stream is already off once the grid stops), retried while the node catches up
    takerFill: (_s, sig) =>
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
      }),
    readBook: (s, id, minSlot) => meter.withPurpose("book-check", () => readBook(conn, book(s), id, minSlot)),
    readPosition: (s, minSlot) => meter.withPurpose("position", () => readPosition(conn, trader, ex, ctx.signer.publicKey, marketOf(s).assetId, minSlot)),
    // the grid and the engine's sync marks in one file, replaced whole (the store takes over in the next step)
    save: async (grid, sync) => {
      mkdirSync(config.dataDir, { recursive: true });
      writeFileSync(`${gridFile}.tmp`, JSON.stringify({ grid, sync }, null, 1));
      renameSync(`${gridFile}.tmp`, gridFile);
    },
    load: async () => readGridFile(gridFile),
    log: (l) => console.log(`${new Date(l.t).toISOString()} [${l.kind}] ${l.msg}`),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    requestCheck: () => soon.request(),
    alert: (kind, message) => {
      alerts.raise(kind, message, Date.now());
      hub.changed();
    },
    // missed during an outage is expected; missed while the stream was live means it can't read some fills
    missedFills: (n, since) => {
      const live = hub.live();
      if (live.stream !== "live" || live.streamSince > since) return;
      alerts.raise("missed-while-live", `The book check found ${n} fill${n > 1 ? "s" : ""} the fill stream did not report, although it was live the whole time. Phoenix may have a fill format the bot can't read yet; the grid stays correct through book checks (up to 5 min late).`, Date.now());
      hub.changed();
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

  /** The stream runs exactly while a grid starts or runs. */
  function syncStream() {
    const g = engine.state().grid;
    // from the moment a grid starts, before its trader id is known: fills that land while Start is still
    // placing orders wait in the engine's queue instead of being found by the first book check
    const want = g?.status === "starting" || g?.status === "running";
    if (want && !stream) {
      const streamSymbol = g!.config.symbol;
      stream = startFillStream({
        url: config.grpcUrl,
        token: config.grpcToken,
        orderbook: marketOf(g!.config.symbol).marketPubkey,
        ourTrader: trader.toBase58(),
        meter,
        onFill: (f) => void engine.onFill(f).then(syncStream).catch((e) => console.error("fill handling failed:", e)),
        onTrades: (t) => {
          hub.addTrades(streamSymbol, t);
          // every trade marks the P&L and is checked against the grid's stop prices
          for (const x of t) engine.onPrice(streamSymbol, x.priceTicks);
        },
        onBlock: (blockhash, height) => ctx.hot.noteBlock(blockhash, height),
        onStatus: (st) => hub.setStream(st),
        onBlockTime: (slot, ms) => hub.setBlockTime(slot, ms),
        // on every connect, the first too: fills between placing the orders and the stream coming up are found at once
        onConnect: () => void engine.check().then(syncStream).catch((e) => console.error("book check failed:", e)),
        log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
      });
    } else if (!want && stream) {
      stream.close();
      stream = null;
      hub.setStream("off");
    }
  }

  await engine.resume();
  syncStream();
  setInterval(() => void engine.check().then(syncStream, (e) => console.error("book check failed:", e)), config.bookCheckSeconds * 1000);
  const flush = (final = false) => {
    try {
      meter.flush(final);
    } catch (e) {
      console.error("could not write RPC usage:", e);
    }
  };
  setInterval(() => flush(), 60_000);
  // a stream outage becomes an alert after 2 minutes: push when the list changes, with no change to trigger it
  let alertIds = "";
  setInterval(() => {
    const ids = alertList().map((a) => a.id).join(",");
    if (ids !== alertIds) hub.changed();
    alertIds = ids;
  }, 15_000);
  // the page's "RPC ~$x/mo" figure, refreshed once a minute and pushed (no page polling)
  const projectRpc = () => hub.setRpcProjected(meter.report("24h").projected30dUsd);
  projectRpc();
  setInterval(projectRpc, 60_000);

  const server = createServer({
    state: async () => snapshot(),
    subscribe: (push) => hub.subscribe(push),
    dismissAlert: (id) => {
      const ok = alerts.dismiss(id);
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

  const shutdown = () => {
    flush(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const NO_MARKS: SyncMarks = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };

/** `{ grid, sync }`, or the bare grid (or null) an older version saved: that one loads with zero marks. */
function readGridFile(file: string): { state: GridState; sync: SyncMarks } | null {
  if (!existsSync(file)) return null;
  const j = JSON.parse(readFileSync(file, "utf8")) as { grid: GridState | null; sync?: SyncMarks } | GridState | null;
  if (!j) return null;
  if ("config" in j) return { state: j, sync: NO_MARKS };
  return j.grid ? { state: j.grid, sync: { ...NO_MARKS, ...j.sync } } : null;
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? e.message : e);
  process.exit(e instanceof ConfigError ? 2 : 1);
});
