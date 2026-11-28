import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Meter, parseRpcMethods } from "../src/meter.js";

const PRICING = { perMillionCalls: 10, perGb: 0.08 };
const tmpFile = () => join(mkdtempSync(join(tmpdir(), "meter-")), "rpc-usage.jsonl");

function clock(start = Date.UTC(2026, 10, 28, 12, 0, 0)) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const rpcBody = (method: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] });
const fakeFetch = (status: number, body: string): typeof fetch => async () => new Response(body, { status });

describe("parseRpcMethods", () => {
  it("parseRpcMethods reads single and batch bodies", () => {
    expect(parseRpcMethods(rpcBody("getAccountInfo"))).toEqual(["getAccountInfo"]);
    expect(parseRpcMethods(JSON.stringify([{ method: "getSlot" }, { method: "getBalance" }]))).toEqual(["getSlot", "getBalance"]);
    expect(parseRpcMethods("x")).toEqual([]);
    expect(parseRpcMethods(undefined)).toEqual([]);
  });
});

describe("Meter", () => {
  it("fetch counts method, purpose and bytes", async () => {
    const c = clock();
    const m = new Meter({ file: tmpFile(), pricing: PRICING, now: c.now, fetchImpl: fakeFetch(200, "a".repeat(1000)) });
    const body = rpcBody("getAccountInfo");
    const res = await m.withPurpose("book-check", () => m.fetch("https://rpc", { method: "POST", body }));
    expect(await res.text()).toHaveLength(1000);
    const r = m.report("1h");
    expect(r.byKind[0]).toMatchObject({ key: "getAccountInfo", calls: 1, bytes: 1000 + Buffer.byteLength(body) });
    expect(r.byPurpose[0]!.key).toBe("book-check");
  });

  it("untagged calls are counted under other", async () => {
    const m = new Meter({ file: tmpFile(), pricing: PRICING, fetchImpl: fakeFetch(200, "{}") });
    await m.fetch("https://rpc", { method: "POST", body: rpcBody("getSlot") });
    expect(m.report("1h").byPurpose[0]!.key).toBe("other");
  });

  it("failed and non-JSON responses are still counted", async () => {
    const m = new Meter({ file: tmpFile(), pricing: PRICING, fetchImpl: fakeFetch(500, "oops") });
    const body = rpcBody("sendTransaction");
    const res = await m.fetch("https://rpc", { method: "POST", body });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("oops");
    const throwing = new Meter({ file: tmpFile(), pricing: PRICING, fetchImpl: async () => { throw new Error("net down"); } });
    await expect(throwing.fetch("https://rpc", { method: "POST", body })).rejects.toThrow("net down");
    expect(m.report("1h").byKind[0]).toMatchObject({ key: "sendTransaction", calls: 1, bytes: 4 + Buffer.byteLength(body) });
    expect(throwing.report("1h").byKind[0]).toMatchObject({ key: "sendTransaction", calls: 1, bytes: Buffer.byteLength(body) });
  });

  it("grpc kinds pay bytes only", () => {
    const m = new Meter({ file: tmpFile(), pricing: PRICING });
    m.record("grpc:transactions", 1_000_000, 1e9, "stream");
    expect(m.report("1h").totals.costUsd).toBeCloseTo(0.08, 9);
    const n = new Meter({ file: tmpFile(), pricing: PRICING });
    n.record("getAccountInfo", 1_000_000, 0, "book-check");
    expect(n.report("1h").totals.costUsd).toBeCloseTo(10, 9);
  });

  it("flush and load keep history across restarts", () => {
    const file = tmpFile();
    const c = clock();
    const m = new Meter({ file, pricing: PRICING, now: c.now });
    m.record("getAccountInfo", 3, 3000, "book-check");
    c.advance(61_000);
    m.flush();
    const again = new Meter({ file, pricing: PRICING, now: c.now });
    again.load();
    expect(again.report("1h").totals).toMatchObject({ calls: 3, bytes: 3000 });
  });

  it("flush does not write the current, unfinished minute twice", () => {
    const file = tmpFile();
    const c = clock();
    const m = new Meter({ file, pricing: PRICING, now: c.now });
    m.record("getSlot", 1, 10);
    m.flush();
    c.advance(61_000);
    m.flush();
    m.flush();
    const again = new Meter({ file, pricing: PRICING, now: c.now });
    again.load();
    expect(again.report("1h").totals.calls).toBe(1);
  });

  it("report series buckets by range", () => {
    const c = clock();
    const m = new Meter({ file: tmpFile(), pricing: PRICING, now: c.now });
    m.record("getSlot", 1, 10);
    c.advance(30 * 86_400_000 - 1);
    const step = (r: ReturnType<Meter["report"]>) => (r.series.length > 1 ? r.series[1]!.t - r.series[0]!.t : null);
    expect(step(m.report("1h"))).toBe(60_000);
    expect(step(m.report("24h"))).toBe(3_600_000);
    expect(step(m.report("7d"))).toBe(3_600_000);
    expect(step(m.report("30d"))).toBe(86_400_000);
  });

  it("projected30dUsd scales the last 24h, or the time so far when shorter", () => {
    const c = clock();
    const m = new Meter({ file: tmpFile(), pricing: PRICING, now: c.now });
    m.record("grpc:transactions", 1, 1e9, "stream"); // $0.08
    c.advance(3_600_000); // 1 h elapsed
    expect(m.report("24h").projected30dUsd).toBeCloseTo(0.08 * 24 * 30, 6);
    c.advance(47 * 3_600_000); // 48 h elapsed; that cost is now older than 24 h
    m.record("grpc:transactions", 1, 2e9, "stream"); // $0.16 in the last 24 h
    expect(m.report("24h").projected30dUsd).toBeCloseTo(0.16 * 30, 6);
  });
});

describe("Meter timeouts", () => {
  it("fetch gives every call a timeout signal unless the caller set one", async () => {
    let seen: AbortSignal | undefined | null;
    const m = new Meter({ file: tmpFile(), pricing: PRICING, fetchImpl: async (_u, init) => ((seen = init?.signal), new Response("{}")) });
    await m.fetch("https://rpc", { method: "POST", body: rpcBody("getSlot") });
    expect(seen).toBeInstanceOf(AbortSignal);
    const mine = new AbortController().signal;
    await m.fetch("https://rpc", { method: "POST", body: rpcBody("getSlot"), signal: mine });
    expect(seen).toBe(mine);
  });
});
