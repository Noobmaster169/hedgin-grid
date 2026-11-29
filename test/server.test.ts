import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ServerDeps, createServer, parseGridConfig } from "../src/server.js";

const calls: { start: unknown[]; stop: unknown[]; range: string[]; close: string[]; dismissed: string[] } = { start: [], stop: [], range: [], close: [], dismissed: [] };
const pushers = new Set<(v: unknown) => void>();
const deps: ServerDeps = {
  state: async () => ({ grid: null }),
  subscribe: (push) => (pushers.add(push), () => void pushers.delete(push)),
  dismissAlert: (id) => (calls.dismissed.push(id), id === "e1"),
  start: async (cfg) => (calls.start.push(cfg), { ok: true }),
  stop: async (opts) => (calls.stop.push(opts), opts.id === 404 ? { status: 404, body: { error: "no live grid 404" } } : { status: 200, body: { ok: true, closed: opts.close ? { nothing: "nothing to close" } : undefined } }),
  markets: () => [{ symbol: "SOL", tickSize: 1, baseLotsDecimals: 2, makerFee: 0, takerFee: 0.0005, maxLeverage: 10 }],
  closePosition: async (sym) => (calls.close.push(sym), sym === "BTC" ? { status: 409, body: { error: "stop the grid first" } } : { status: 200, body: { lots: 3, side: "sell", signature: "x" } }),
  rpcUsage: (range) => (calls.range.push(range), { range }),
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
  it("server refuses non-local hosts and cross-site origins", async () => {
    // fetch can't override Host, so send the DNS-rebinding case with node:http
    const status = await new Promise<number>((resolve, reject) => {
      const r = request(`${base}/api/state`, { headers: { host: "evil.example" } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      r.on("error", reject);
      r.end();
    });
    expect(status).toBe(403);
    expect((await post("/api/stop", {}, { origin: "http://evil.example" })).status).toBe(403);
    expect((await fetch(`${base}/api/stop`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
  });

  it("POST /api/start validates and forwards the GridConfig", async () => {
    const bad = await post("/api/start", { symbol: "SOL", lower: 90, upper: 110, usdPerOrder: 50 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: expect.stringMatching(/levels/) });
    const noBudget = await post("/api/start", { symbol: "sol", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 });
    expect(noBudget.status).toBe(400);
    expect(await noBudget.json()).toEqual({ error: "investment must be a number" });
    const ok = await post("/api/start", { symbol: "sol", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, investment: 500 });
    expect(ok.status).toBe(200);
    expect(calls.start.at(-1)).toEqual({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50, marginBudgetUsd: 500 });
  });

  it("parseGridConfig takes optional stop prices and rejects ones that are not numbers", () => {
    const base = { symbol: "sol", lower: 1, upper: 2, levels: 2, usdPerOrder: 1, investment: 10 };
    const parsed = { symbol: "SOL", lower: 1, upper: 2, levels: 2, usdPerOrder: 1, marginBudgetUsd: 10 };
    expect(parseGridConfig(base)).toEqual(parsed);
    expect(parseGridConfig({ ...base, stopBelow: 0.5, stopAbove: null })).toEqual({ ...parsed, stopBelow: 0.5 });
    expect(parseGridConfig({ ...base, stopAbove: "3" })).toEqual({ error: "stopAbove must be a number" });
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

  it("GET /api/rpc-usage defaults the range to 24h", async () => {
    expect(await (await fetch(`${base}/api/rpc-usage`)).json()).toEqual({ range: "24h" });
    expect(await (await fetch(`${base}/api/rpc-usage?range=7d`)).json()).toEqual({ range: "7d" });
    expect(await (await fetch(`${base}/api/rpc-usage?range=bogus`)).json()).toEqual({ range: "24h" });
  });

  it("POST /api/alerts/dismiss clears one alert by id", async () => {
    expect((await post("/api/alerts/dismiss", { id: "e1" })).status).toBe(200);
    expect(calls.dismissed).toEqual(["e1"]);
    expect((await post("/api/alerts/dismiss", { id: "nope" })).status).toBe(404);
    expect((await post("/api/alerts/dismiss", {})).status).toBe(400);
    expect((await post("/api/alerts/dismiss", { id: "e1" }, { origin: "http://evil.example" })).status).toBe(403);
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
    for (const p of pushers) p({ grid: { e: 3 } });
    await until('data: {"grid":{"e":3}}\n\n');
    res.destroy();
    await new Promise((r) => setTimeout(r, 30));
    expect(pushers.size).toBe(0);
  });

  it("serves the pages and 404s the rest", async () => {
    expect(await (await fetch(`${base}/`)).text()).toBe("<p>hi</p>");
    expect((await fetch(`${base}/nope.html`)).status).toBe(404);
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
  });

  it("POST /api/stop forwards close", async () => {
    const r = await post("/api/stop", { close: true });
    expect(calls.stop.at(-1)).toEqual({ close: true });
    expect(await r.json()).toEqual({ ok: true, closed: { nothing: "nothing to close" } });
    await post("/api/stop", {});
    expect(calls.stop.at(-1)).toEqual({ close: false });
  });

  it("POST /api/stop takes an optional grid id and passes the status through", async () => {
    await post("/api/stop", { id: 3 });
    expect(calls.stop.at(-1)).toEqual({ close: false, id: 3 });
    const missing = await post("/api/stop", { id: 404 });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "no live grid 404" });
    const n = calls.stop.length;
    for (const id of ["3", 1.5, -1, 0]) expect((await post("/api/stop", { id })).status).toBe(400);
    expect(calls.stop).toHaveLength(n);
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

