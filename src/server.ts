import { type IncomingMessage, type Server, type ServerResponse, createServer as httpServer } from "node:http";
import type { GridConfig } from "./grid.js";
import { jsonSafe } from "./live.js";
import type { Range } from "./meter.js";

/** What the server calls; `src/api.ts` builds most of it from the manager, the store and the account. */
export interface ServerDeps {
  state(): Promise<unknown>;
  /** Calls `push` with the full state as JSON (serialised once for every subscriber) on every change until the returned function is called. */
  subscribe(push: (json: string) => void): () => void;
  /** `live`: the live and halted grids; else every grid, newest first, a page before grid id `before`. */
  grids(q: { live?: boolean; before?: number }): Promise<unknown[]>;
  /** The grid, or null when there is none with that id (404). */
  grid(id: number): Promise<unknown | null>;
  /** A page of its fills, newest first, before the cursor `before`; null when there is no such grid. */
  fills(id: number, before?: number): Promise<{ rows: unknown[]; next: number | null } | null>;
  /** A page of its log, newest first, before event id `before`; null when there is no such grid. */
  events(id: number, before?: number): Promise<unknown[] | null>;
  /** Its P&L snapshots; null when there is no such grid. */
  pnl(id: number): Promise<unknown[] | null>;
  start(cfg: GridConfig): Promise<{ ok: true; id: number } | { error: string }>;
  /** Stops grid `id`; `status` is the HTTP status to answer with. */
  stop(id: number, opts: { close: boolean }): Promise<{ status: number; body: unknown }>;
  /** Flattens the whole position on a market; `status` is the HTTP status to answer with. */
  closePosition(symbol: string): Promise<{ status: number; body: unknown }>;
  /** Clears one dismissible alert; false when there is none with that id. */
  dismissAlert(id: string): boolean | Promise<boolean>;
  /** Active markets with the fields the terminal needs. */
  markets(): unknown[];
  rpcUsage(range: Range, symbol?: string): unknown;
  /** A file of the page, or null. */
  page(path: string): { type: string; body: Buffer } | null;
}

const RANGES: Range[] = ["1h", "24h", "7d", "30d"];
/** A comment line now and then keeps idle proxies from closing the event stream. */
const KEEPALIVE_MS = 20_000;
const ASSET = /^\/(index\.html|assets\/[\w.-]+\.(js|css|woff2?|svg))$/;
const MAX_BODY = 16 * 1024;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const hostName = (host: string) => host.replace(/:\d+$/, "").toLowerCase();
const ID = /^\d{1,12}$/;
const SYMBOL = /^[A-Za-z0-9]{1,16}$/;
/** `/api/grids/:id` and its sub-routes; the id is checked apart, so a bad one answers 400, not 404. */
const GRID_PATH = /^\/api\/grids\/([^/]*)(?:\/(fills|events|pnl|stop))?$/;

/** Sent on every response: no other site may frame the page; the page loads only its own files. */
const SECURITY = {
  "x-frame-options": "DENY",
  // the terminal draws charts and stats straight from Phoenix's public API and websocket
  "content-security-policy":
    "default-src 'self'; connect-src 'self' https://perp-api.phoenix.trade wss://perp-api.phoenix.trade; font-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://phoenixcdn.trade; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);

/** Checks a Start request; nothing runs on an error (pure). Range rules live in buildGrid. */
export function parseGridConfig(raw: unknown): GridConfig | { error: string } {
  const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (typeof b.symbol !== "string" || !SYMBOL.test(b.symbol)) return { error: "symbol is required (letters and digits)" };
  for (const k of ["lower", "upper", "levels", "usdPerOrder"] as const) if (!num(b[k])) return { error: `${k} must be a number` };
  // the grid's margin budget: required, the share of the vault's collateral this grid may use
  if (!num(b.investment)) return { error: "investment must be a number" };
  if (!((b.investment as number) > 0)) return { error: "investment must be positive" };
  const cfg: GridConfig = { symbol: b.symbol.toUpperCase(), lower: b.lower as number, upper: b.upper as number, levels: b.levels as number, usdPerOrder: b.usdPerOrder as number, marginBudgetUsd: b.investment as number };
  // the mode is optional: absent = neutral (left out, as on every grid before modes)
  if (b.mode !== undefined && b.mode !== null) {
    if (b.mode !== "neutral" && b.mode !== "long" && b.mode !== "short") return { error: "mode must be neutral, long or short" };
    cfg.mode = b.mode;
  }
  // stop prices are optional: absent or null = none
  for (const k of ["stopBelow", "stopAbove"] as const) {
    if (b[k] === undefined || b[k] === null) continue;
    if (!num(b[k])) return { error: `${k} must be a number` };
    cfg[k] = b[k] as number;
  }
  return cfg;
}

/**
 * Only the page itself may call the API: the Host must be local (stops DNS
 * rebinding), a POST must be JSON (forces a CORS preflight, never granted), and an Origin must be ours.
 */
function refuse(req: IncomingMessage): { status: number; error: string } | null {
  const host = req.headers.host ?? "";
  if (!LOCAL_HOSTS.has(hostName(host))) return { status: 403, error: "only localhost may use this server" };
  if (req.method === "POST") {
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return { status: 415, error: "content-type must be application/json" };
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`) return { status: 403, error: "requests from other sites are refused" };
  }
  return null;
}


function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { ...SECURITY, "content-type": "application/json; charset=utf-8" });
  res.end(jsonSafe(value));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("body is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

/** Server-sent events: the state at once, then the full state again on every change (local, so no diffs). */
async function eventStream(req: IncomingMessage, res: ServerResponse, deps: ServerDeps) {
  res.writeHead(200, { ...SECURITY, "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive", "x-accel-buffering": "no" });
  const write = (json: string) => res.write(`data: ${json}\n\n`);
  try {
    write(jsonSafe(await deps.state()));
  } catch {
    // the headers are sent: the stream ends, and the page reconnects
    res.end();
    return;
  }
  const unsubscribe = deps.subscribe(write);
  const keepalive = setInterval(() => res.write(": keepalive\n\n"), KEEPALIVE_MS);
  req.on("close", () => {
    clearInterval(keepalive);
    unsubscribe();
  });
}

/** The pages' HTTP server. The caller listens on 127.0.0.1 only: whoever reaches it can trade. */
export function createServer(deps: ServerDeps): Server {
  return httpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const no = refuse(req);
    if (no) {
      req.resume();
      return send(res, no.status, { error: no.error });
    }
    /** The POST body as an object; an unreadable one has been answered (400) and is null. */
    const body = async (): Promise<Record<string, unknown> | null> => {
      try {
        const raw = await readBody(req);
        return (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      } catch (e) {
        send(res, 400, { error: (e as Error).message });
        return null;
      }
    };
    /** `?before=`: absent, or a whole number (else 400 and undefined is never mistaken for it). */
    const before = (): number | undefined | false => {
      const v = url.searchParams.get("before");
      if (v === null) return undefined;
      if (ID.test(v)) return Number(v);
      send(res, 400, { error: "before must be a number" });
      return false;
    };
    try {
      if (req.method === "GET" && path === "/api/state") return send(res, 200, await deps.state());
      if (req.method === "GET" && path === "/api/events") return await eventStream(req, res, deps);
      if (req.method === "GET" && path === "/api/markets") return send(res, 200, deps.markets());
      if (req.method === "GET" && path === "/api/rpc-usage") {
        const r = url.searchParams.get("range") as Range;
        const symbol = url.searchParams.get("symbol");
        if (symbol !== null && !SYMBOL.test(symbol)) return send(res, 400, { error: "symbol must be letters and digits" });
        return send(res, 200, deps.rpcUsage(RANGES.includes(r) ? r : "24h", symbol === null ? undefined : symbol.toUpperCase()));
      }
      if (req.method === "GET" && path === "/api/grids") {
        const status = url.searchParams.get("status") ?? "all";
        if (status !== "live" && status !== "all") return send(res, 400, { error: "status must be live or all" });
        const b = before();
        if (b === false) return;
        return send(res, 200, await deps.grids(status === "live" ? { live: true } : b === undefined ? {} : { before: b }));
      }
      if (req.method === "POST" && path === "/api/grids") {
        const b = await body();
        if (!b) return;
        const cfg = parseGridConfig(b);
        if ("error" in cfg) return send(res, 400, cfg);
        const r = await deps.start(cfg);
        return send(res, "error" in r ? 400 : 200, r);
      }
      const grid = GRID_PATH.exec(path);
      if (grid && (req.method === "GET" ? grid[2] !== "stop" : req.method === "POST" && grid[2] === "stop")) {
        if (!ID.test(grid[1]!)) return send(res, 400, { error: "id must be a number" });
        const id = Number(grid[1]);
        const none = () => send(res, 404, { error: "no such grid" });
        if (grid[2] === "stop") {
          const b = await body();
          if (!b) return;
          const r = await deps.stop(id, { close: b.close === true });
          return send(res, r.status, r.body);
        }
        if (grid[2] === "pnl") {
          const rows = await deps.pnl(id);
          return rows ? send(res, 200, rows) : none();
        }
        if (grid[2] === "fills" || grid[2] === "events") {
          const b = before();
          if (b === false) return;
          const page = grid[2] === "fills" ? await deps.fills(id, b) : await deps.events(id, b);
          return page ? send(res, 200, page) : none();
        }
        const g = await deps.grid(id);
        return g ? send(res, 200, g) : none();
      }
      if (req.method === "POST" && (path === "/api/close-position" || path === "/api/alerts/dismiss")) {
        const b = await body();
        if (!b) return;
        if (path === "/api/alerts/dismiss") {
          if (typeof b.id !== "string" || !b.id || b.id.length > 64) return send(res, 400, { error: "id is required" });
          return (await deps.dismissAlert(b.id)) ? send(res, 200, { ok: true }) : send(res, 404, { error: "no such alert" });
        }
        if (typeof b.symbol !== "string" || !SYMBOL.test(b.symbol)) return send(res, 400, { error: "symbol is required (letters and digits)" });
        const r = await deps.closePosition(b.symbol.toUpperCase());
        return send(res, r.status, r.body);
      }
      if (req.method === "GET" && !path.startsWith("/api/")) {
        // the Vite build: index.html and hashed assets; any other extension-less path is the app itself
        const name = path === "/" ? "/index.html" : ASSET.test(path) ? path : !/\.[a-z0-9]+$/i.test(path) ? "/index.html" : null;
        const file = name ? deps.page(name) : null;
        if (file) {
          res.writeHead(200, { ...SECURITY, "content-type": file.type });
          return res.end(file.body);
        }
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });
}
