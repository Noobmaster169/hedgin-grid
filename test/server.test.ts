import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ServerDeps, createServer, parseGridConfig } from "../src/server.js";

const calls: { start: unknown[]; stop: number; range: string[] } = { start: [], stop: 0, range: [] };
const deps: ServerDeps = {
  state: async () => ({ grid: null }),
  start: async (cfg) => (calls.start.push(cfg), { ok: true }),
  stop: async () => void calls.stop++,
  rpcUsage: (range) => (calls.range.push(range), { range }),
  page: (p) => (p === "/index.html" ? { type: "text/html", body: Buffer.from("<p>hi</p>") } : null),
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
    const ok = await post("/api/start", { symbol: "sol", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 });
    expect(ok.status).toBe(200);
    expect(calls.start.at(-1)).toEqual({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 });
  });

  it("parseGridConfig rejects non-numbers and odd symbols", () => {
    expect(parseGridConfig({ symbol: "S O L", lower: 1, upper: 2, levels: 2, usdPerOrder: 1 })).toHaveProperty("error");
    expect(parseGridConfig({ symbol: "SOL", lower: "1", upper: 2, levels: 2, usdPerOrder: 1 })).toHaveProperty("error");
  });

  it("GET /api/rpc-usage defaults the range to 24h", async () => {
    expect(await (await fetch(`${base}/api/rpc-usage`)).json()).toEqual({ range: "24h" });
    expect(await (await fetch(`${base}/api/rpc-usage?range=7d`)).json()).toEqual({ range: "7d" });
    expect(await (await fetch(`${base}/api/rpc-usage?range=bogus`)).json()).toEqual({ range: "24h" });
  });

  it("serves the pages and 404s the rest", async () => {
    expect(await (await fetch(`${base}/`)).text()).toBe("<p>hi</p>");
    expect((await fetch(`${base}/nope.html`)).status).toBe(404);
  });
});
