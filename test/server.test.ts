import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ServerDeps, createServer, parseGridConfig } from "../src/server.js";

const calls: { start: unknown[]; stop: unknown[]; range: unknown[]; close: string[]; dismissed: string[]; grids: unknown[]; fills: unknown[]; events: unknown[] } = { start: [], stop: [], range: [], close: [], dismissed: [], grids: [], fills: [], events: [] };
const pushers = new Set<(json: string) => void>();
let stateFails = false;
/** Grid 7 exists (live); 8 is stopped; 13 throws; every other id is unknown. */
const known = (id: number) => id === 7 || id === 8 || id === 13;
const boom = (id: number) => {
  if (id === 13) throw new Error("grid 13 is broken");
};
const deps: ServerDeps = {
  state: async () => {
    if (stateFails) throw new Error("no state");
    return { grid: null };
  },
  subscribe: (push) => (pushers.add(push), () => void pushers.delete(push)),
  grids: async (q) => (calls.grids.push(q), q.live ? [{ id: 7 }] : [{ id: 8 }, { id: 7 }]),
  grid: async (id) => (boom(id), known(id) ? { id, grid: { status: id === 7 ? "running" : "stopped" } } : null),
  fills: async (id, before) => (boom(id), calls.fills.push([id, before]), known(id) ? { rows: [{ t: 1 }], next: null } : null),
  events: async (id, before) => (calls.events.push([id, before]), known(id) ? [{ id: 3, kind: "fill" }] : null),
  pnl: async (id) => (known(id) ? [{ at: 1, markTicks: 2 }] : null),
  dismissAlert: (id) => (calls.dismissed.push(id), id === "e:1"),
  start: async (cfg) => (calls.start.push(cfg), cfg.symbol === "BTC" ? { error: "a grid is already running on BTC; stop it first" } : { ok: true, id: 9 }),
  stop: async (id, opts) => (calls.stop.push([id, opts]), id === 7 ? { status: 200, body: { ok: true, closed: opts.close ? { nothing: "nothing to close" } : undefined } } : { status: 404, body: { error: `no live grid ${id}` } }),
  markets: () => [{ symbol: "SOL", tickSize: 1, baseLotsDecimals: 2, makerFee: 0, takerFee: 0.0005, maxLeverage: 10 }],
  closePosition: async (sym) => (calls.close.push(sym), sym === "BTC" ? { status: 409, body: { error: "stop the grid first" } } : { status: 200, body: { lots: 3, side: "sell", signature: "x" } }),
  rpcUsage: (range, symbol) => (calls.range.push([range, symbol]), { range, symbol: symbol ?? null }),
  page: (p) => (p === "/index.html" ? { type: "text/html", body: Buffer.from("<p>hi</p>") } : p === "/assets/app-1a2b.js" ? { type: "text/javascript", body: Buffer.from("js") } : null),
};
const server = createServer(deps);
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("server", () => {
  /** A request with any Host header (fetch can't override Host, so node:http sends it). */
  const raw = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<number>((resolve, reject) => {
      const r = request(`${base}${path}`, { method, headers }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      r.on("error", reject);
      r.end(body);
    });

  it("server refuses non-local hosts and cross-site origins", async () => {
    expect(await raw("GET", "/api/state", { host: "evil.example" })).toBe(403);
    expect((await post("/api/grids/7/stop", {}, { origin: "http://evil.example" })).status).toBe(403);
    expect((await fetch(`${base}/api/grids/7/stop`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
  });

  it("every new POST route refuses a non-local Host, another site's Origin and a body that is not JSON", async () => {
    const n = { start: calls.start.length, stop: calls.stop.length };
    for (const path of ["/api/grids", "/api/grids/7/stop"]) {
      expect(await raw("POST", path, { host: "evil.example", "content-type": "application/json" }, "{}")).toBe(403);
      expect((await post(path, {}, { origin: "http://evil.example" })).status).toBe(403);
      expect((await fetch(base + path, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    }
    expect(calls.start).toHaveLength(n.start);
    expect(calls.stop).toHaveLength(n.stop);
  });

  it("the old /api/start and /api/stop answer 404", async () => {
    const n = { start: calls.start.length, stop: calls.stop.length };
    expect((await post("/api/start", { symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, investment: 500 })).status).toBe(404);
    expect((await post("/api/stop", { close: true })).status).toBe(404);
    expect(calls.start).toHaveLength(n.start);
    expect(calls.stop).toHaveLength(n.stop);
  });

  it("POST /api/grids validates and forwards the GridConfig, answering the new grid's id", async () => {
    const bad = await post("/api/grids", { symbol: "SOL", lower: 90, upper: 110, usdPerOrder: 50 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: expect.stringMatching(/levels/) });
    const noBudget = await post("/api/grids", { symbol: "sol", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 });
    expect(noBudget.status).toBe(400);
    expect(await noBudget.json()).toEqual({ error: "investment must be a number" });
    const ok = await post("/api/grids", { symbol: "sol", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, investment: 500 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, id: 9 });
    expect(calls.start.at(-1)).toEqual({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, marginBudgetUsd: 500 });
    const refused = await post("/api/grids", { symbol: "btc", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, investment: 500 });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "a grid is already running on BTC; stop it first" });
  });

  it("GET /api/grids lists every grid, or the live ones, paged by grid id", async () => {
    expect(await (await fetch(`${base}/api/grids`)).json()).toEqual([{ id: 8 }, { id: 7 }]);
    expect(calls.grids.at(-1)).toEqual({});
    await fetch(`${base}/api/grids?status=all&before=8`);
    expect(calls.grids.at(-1)).toEqual({ before: 8 });
    expect(await (await fetch(`${base}/api/grids?status=live`)).json()).toEqual([{ id: 7 }]);
    expect(calls.grids.at(-1)).toEqual({ live: true });
    const n = calls.grids.length;
    const zzz = await fetch(`${base}/api/grids?status=zzz`);
    expect(zzz.status).toBe(400);
    expect(await zzz.json()).toEqual({ error: "status must be live or all" });
    const abc = await fetch(`${base}/api/grids?before=abc`);
    expect(abc.status).toBe(400);
    expect(await abc.json()).toEqual({ error: "before must be a number" });
    expect(calls.grids).toHaveLength(n);
  });

  it("GET /api/grids/:id answers the grid; a bad id 400, an unknown one 404", async () => {
    expect(await (await fetch(`${base}/api/grids/8`)).json()).toEqual({ id: 8, grid: { status: "stopped" } });
    for (const id of ["abc", "-1", "1.5", "1234567890123", "%20"]) {
      const r = await fetch(`${base}/api/grids/${id}`);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "id must be a number" });
    }
    const none = await fetch(`${base}/api/grids/404`);
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ error: "no such grid" });
    expect((await fetch(`${base}/api/grids/7/nope`)).status).toBe(404);
  });

  it("a grid route that throws answers 500 for that request only", async () => {
    const r = await fetch(`${base}/api/grids/13`);
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "grid 13 is broken" });
    expect((await fetch(`${base}/api/grids/13/fills`)).status).toBe(500);
    expect((await fetch(`${base}/api/grids/7`)).status).toBe(200);
  });

  it("GET /api/grids/:id/fills pages by cursor", async () => {
    expect(await (await fetch(`${base}/api/grids/7/fills`)).json()).toEqual({ rows: [{ t: 1 }], next: null });
    expect(calls.fills.at(-1)).toEqual([7, undefined]);
    await fetch(`${base}/api/grids/7/fills?before=55`);
    expect(calls.fills.at(-1)).toEqual([7, 55]);
    expect((await fetch(`${base}/api/grids/7/fills?before=abc`)).status).toBe(400);
    expect((await fetch(`${base}/api/grids/x/fills`)).status).toBe(400);
    expect(await (await fetch(`${base}/api/grids/404/fills`)).json()).toEqual({ error: "no such grid" });
  });

  it("GET /api/grids/:id/events pages by event id", async () => {
    expect(await (await fetch(`${base}/api/grids/7/events?before=12`)).json()).toEqual([{ id: 3, kind: "fill" }]);
    expect(calls.events.at(-1)).toEqual([7, 12]);
    expect((await fetch(`${base}/api/grids/7/events?before=1e3`)).status).toBe(400);
    expect((await fetch(`${base}/api/grids/1.0/events`)).status).toBe(400);
    expect((await fetch(`${base}/api/grids/404/events`)).status).toBe(404);
  });

  it("GET /api/grids/:id/pnl answers the snapshots", async () => {
    expect(await (await fetch(`${base}/api/grids/8/pnl`)).json()).toEqual([{ at: 1, markTicks: 2 }]);
    expect((await fetch(`${base}/api/grids/abc/pnl`)).status).toBe(400);
    expect((await fetch(`${base}/api/grids/404/pnl`)).status).toBe(404);
  });

  it("POST /api/grids/:id/stop forwards close and passes the status through", async () => {
    const r = await post("/api/grids/7/stop", { close: true });
    expect(calls.stop.at(-1)).toEqual([7, { close: true }]);
    expect(await r.json()).toEqual({ ok: true, closed: { nothing: "nothing to close" } });
    await post("/api/grids/7/stop", {});
    expect(calls.stop.at(-1)).toEqual([7, { close: false }]);
    const missing = await post("/api/grids/404/stop", { close: false });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "no live grid 404" });
    const n = calls.stop.length;
    const bad = await post("/api/grids/abc/stop", {});
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "id must be a number" });
    expect(calls.stop).toHaveLength(n);
  });

  it("parseGridConfig takes optional stop prices and rejects ones that are not numbers", () => {
    const base = { symbol: "sol", lower: 1, upper: 2, levels: 2, usdPerOrder: 1, investment: 10 };
    const parsed = { symbol: "SOL", lower: 1, upper: 2, levels: 2, usdPerOrder: 1, marginBudgetUsd: 10 };
    expect(parseGridConfig(base)).toEqual(parsed);
    expect(parseGridConfig({ ...base, stopBelow: 0.5, stopAbove: null })).toEqual({ ...parsed, stopBelow: 0.5 });
    expect(parseGridConfig({ ...base, stopAbove: "3" })).toEqual({ error: "stopAbove must be a number" });
  });

  it("parseGridConfig takes a mode: absent stays absent, others are refused", () => {
    const base = { symbol: "sol", lower: 1, upper: 2, levels: 2, usdPerOrder: 1, investment: 10 };
    expect(parseGridConfig({ ...base, mode: "long" })).toMatchObject({ mode: "long" });
    expect(parseGridConfig({ ...base, mode: "short" })).toMatchObject({ mode: "short" });
    expect(parseGridConfig({ ...base, mode: "neutral" })).toMatchObject({ mode: "neutral" });
    expect("mode" in (parseGridConfig(base) as object)).toBe(false);
    expect(parseGridConfig({ ...base, mode: "up" })).toEqual({ error: "mode must be neutral, long or short" });
  });

  it("parseGridConfig rejects non-numbers and odd symbols", () => {
    expect(parseGridConfig({ symbol: "S O L", lower: 1, upper: 2, levels: 2, usdPerOrder: 1 })).toHaveProperty("error");
    expect(parseGridConfig({ symbol: "SOL", lower: "1", upper: 2, levels: 2, usdPerOrder: 1, investment: 10 })).toHaveProperty("error");
  });

  it("parseGridConfig requires a positive investment, kept as the grid's margin budget", () => {
    const base = { symbol: "SOL", lower: 1, upper: 2, levels: 2, usdPerOrder: 1 };
    expect(parseGridConfig(base)).toEqual({ error: "investment must be a number" });
    expect(parseGridConfig({ ...base, investment: "10" })).toEqual({ error: "investment must be a number" });
    expect(parseGridConfig({ ...base, investment: Number.NaN })).toEqual({ error: "investment must be a number" });
    expect(parseGridConfig({ ...base, investment: 0 })).toEqual({ error: "investment must be positive" });
    expect(parseGridConfig({ ...base, investment: -5 })).toEqual({ error: "investment must be positive" });
    expect(parseGridConfig({ ...base, investment: 25 })).toHaveProperty("marginBudgetUsd", 25);
  });

  it("GET /api/rpc-usage defaults the range to 24h and takes an optional market", async () => {
    expect(await (await fetch(`${base}/api/rpc-usage`)).json()).toEqual({ range: "24h", symbol: null });
    expect(await (await fetch(`${base}/api/rpc-usage?range=7d`)).json()).toEqual({ range: "7d", symbol: null });
    expect(await (await fetch(`${base}/api/rpc-usage?range=bogus`)).json()).toEqual({ range: "24h", symbol: null });
    expect(await (await fetch(`${base}/api/rpc-usage?range=1h&symbol=sol`)).json()).toEqual({ range: "1h", symbol: "SOL" });
    expect((await fetch(`${base}/api/rpc-usage?symbol=S%20O`)).status).toBe(400);
  });

  it("POST /api/alerts/dismiss clears one alert by id", async () => {
    expect((await post("/api/alerts/dismiss", { id: "e:1" })).status).toBe(200);
    expect(calls.dismissed).toEqual(["e:1"]);
    expect((await post("/api/alerts/dismiss", { id: "nope" })).status).toBe(404);
    expect((await post("/api/alerts/dismiss", {})).status).toBe(400);
    expect((await post("/api/alerts/dismiss", { id: "e:1" }, { origin: "http://evil.example" })).status).toBe(403);
  });

  it("GET /api/events streams the state now, then every push, and lets go on disconnect", async () => {
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const r = request(`${base}/api/events`, resolve);
      r.on("error", reject);
      r.end();
    });
    expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
    expect(res.headers["x-accel-buffering"]).toBe("no");
    let text = "";
    const until = (needle: string) =>
      new Promise<void>((resolve) => {
        const on = (c: Buffer) => {
          text += c.toString();
          if (text.includes(needle)) (res.off("data", on), resolve());
        };
        res.on("data", on);
      });
    await until('data: {"grid":null}\n\n');
    expect(pushers.size).toBe(1);
    for (const p of pushers) p('{"grid":{"e":3}}');
    await until('data: {"grid":{"e":3}}\n\n');
    res.destroy();
    await new Promise((r) => setTimeout(r, 30));
    expect(pushers.size).toBe(0);
  });

  it("GET /api/events ends cleanly when the first state cannot be built, and the server goes on", async () => {
    stateFails = true;
    const ended = await new Promise<string>((resolve, reject) => {
      const r = request(`${base}/api/events`, (res) => {
        let text = "";
        res.on("data", (c: Buffer) => (text += c.toString()));
        res.on("end", () => resolve(text));
      });
      r.on("error", reject);
      r.end();
    });
    stateFails = false;
    expect(ended).toBe("");
    expect(pushers.size).toBe(0);
    expect((await fetch(`${base}/api/state`)).status).toBe(200);
  });

  it("serves the pages and 404s the rest", async () => {
    expect(await (await fetch(`${base}/`)).text()).toBe("<p>hi</p>");
    expect((await fetch(`${base}/nope.html`)).status).toBe(404);
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
  });

  it("POST /api/close-position validates the symbol and passes the status through", async () => {
    expect((await post("/api/close-position", { symbol: "S O L" })).status).toBe(400);
    const busy = await post("/api/close-position", { symbol: "btc" });
    expect(busy.status).toBe(409);
    expect(calls.close.at(-1)).toBe("BTC");
    expect(await (await post("/api/close-position", { symbol: "SOL" })).json()).toMatchObject({ lots: 3 });
  });

  it("GET /api/markets returns the list", async () => {
    expect(await (await fetch(`${base}/api/markets`)).json()).toEqual([expect.objectContaining({ symbol: "SOL", maxLeverage: 10 })]);
  });

  it("unknown non-api paths fall back to index.html", async () => {
    expect(await (await fetch(`${base}/levels`)).text()).toBe("<p>hi</p>");
  });

  it("asset paths are served with their content type", async () => {
    const r = await fetch(`${base}/assets/app-1a2b.js`);
    expect(r.headers.get("content-type")).toBe("text/javascript");
    expect(await r.text()).toBe("js");
  });

  it("CSP allows Phoenix's API and websocket", async () => {
    const csp = (await fetch(`${base}/api/state`)).headers.get("content-security-policy") ?? "";
    expect(csp).toContain("connect-src 'self' https://perp-api.phoenix.trade wss://perp-api.phoenix.trade");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("img-src 'self' data: https://phoenixcdn.trade");
  });
});

