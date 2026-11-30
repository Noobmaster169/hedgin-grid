import { describe, expect, it } from "vitest";
import { Meter, parseRpcMethods } from "../src/meter.js";
import { MemoryStore } from "../src/store/memoryStore.js";
import type { UsageRow } from "../src/store/store.js";

const PRICING = { perMillionCalls: 10, perGb: 0.08 };
/** The store's usage table as the meter's sink; `writes` holds each `add` call's rows. */
function storeSink(store = new MemoryStore()) {
  const writes: UsageRow[][] = [];
  return { store, writes, add: async (rows: UsageRow[]) => (writes.push(rows), store.addUsage(rows)), since: (ms: number) => store.usageSince(ms) };
}
const tmpFile = () => storeSink();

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
    const m = new Meter({ sink: tmpFile(), pricing: PRICING, now: c.now, fetchImpl: fakeFetch(200, "a".repeat(1000)) });
    const body = rpcBody("getAccountInfo");
    const res = await m.withPurpose("book-check", () => m.fetch("https://rpc", { method: "POST", body }));
    expect(await res.text()).toHaveLength(1000);
    const r = m.report("1h");
    expect(r.byKind[0]).toMatchObject({ key: "getAccountInfo", calls: 1, bytes: 1000 + Buffer.byteLength(body) });
    expect(r.byPurpose[0]!.key).toBe("book-check");
  });

  it("untagged calls are counted under other", async () => {
    const m = new Meter({ sink: tmpFile(), pricing: PRICING, fetchImpl: fakeFetch(200, "{}") });
    await m.fetch("https://rpc", { method: "POST", body: rpcBody("getSlot") });
    expect(m.report("1h").byPurpose[0]!.key).toBe("other");
  });

  it("failed and non-JSON responses are still counted", async () => {
    const m = new Meter({ sink: tmpFile(), pricing: PRICING, fetchImpl: fakeFetch(500, "oops") });
    const body = rpcBody("sendTransaction");
    const res = await m.fetch("https://rpc", { method: "POST", body });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("oops");
    const throwing = new Meter({ sink: tmpFile(), pricing: PRICING, fetchImpl: async () => { throw new Error("net down"); } });
    await expect(throwing.fetch("https://rpc", { method: "POST", body })).rejects.toThrow("net down");
    expect(m.report("1h").byKind[0]).toMatchObject({ key: "sendTransaction", calls: 1, bytes: 4 + Buffer.byteLength(body) });
    expect(throwing.report("1h").byKind[0]).toMatchObject({ key: "sendTransaction", calls: 1, bytes: Buffer.byteLength(body) });
  });

  it("grpc kinds pay bytes only", () => {
    const m = new Meter({ sink: tmpFile(), pricing: PRICING });
    m.record("grpc:transactions", 1_000_000, 1e9, "stream");
    expect(m.report("1h").totals.costUsd).toBeCloseTo(0.08, 9);
    const n = new Meter({ sink: tmpFile(), pricing: PRICING });
    n.record("getAccountInfo", 1_000_000, 0, "book-check");
    expect(n.report("1h").totals.costUsd).toBeCloseTo(10, 9);
  });

  it("flush and load keep history across restarts", async () => {
    const sink = storeSink();
    const c = clock();
    const m = new Meter({ sink, pricing: PRICING, now: c.now });
    m.record("getAccountInfo", 3, 3000, "book-check");
    c.advance(61_000);
    await m.flush();
    const again = new Meter({ sink, pricing: PRICING, now: c.now });
    await again.load();
    expect(again.report("1h").totals).toMatchObject({ calls: 3, bytes: 3000 });
    expect(again.report("1h").byPurpose[0]).toMatchObject({ key: "book-check", calls: 3 });
    expect(again.report("1h").totals.costUsd).toBeCloseTo(m.report("1h").totals.costUsd, 12);
  });

  it("a flush drops from memory the minutes older than 31 days (the stored rows stay)", async () => {
    const sink = storeSink();
    const c = clock();
    const t0 = c.now();
    const m = new Meter({ sink, pricing: PRICING, now: c.now });
    m.record("getAccountInfo", 1, 100, "book-check");
    c.advance(61_000);
    await m.flush();
    expect(m.report("30d").since).toBe(t0);
    c.advance(31 * 86_400_000 - 120_000); // the first minute is still within 31 days
    m.record("getSlot", 1, 10);
    await m.flush();
    expect(m.report("30d").since).toBe(t0);
    c.advance(120_000);
    await m.flush();
    expect(m.report("30d").since).toBeGreaterThan(t0);
    expect(m.report("30d").totals.calls).toBe(1);
    expect((await sink.since(0)).some((r) => r.minute === t0)).toBe(true);
  });

  it("flush does not write the current, unfinished minute twice", async () => {
    const sink = storeSink();
    const c = clock();
    const m = new Meter({ sink, pricing: PRICING, now: c.now });
    m.record("getSlot", 1, 10);
    await m.flush();
    c.advance(61_000);
    await m.flush();
    await m.flush();
    const again = new Meter({ sink, pricing: PRICING, now: c.now });
    await again.load();
    expect(again.report("1h").totals.calls).toBe(1);
  });

  it("a finished minute is written once to the sink with its market", async () => {
    const sink = storeSink();
    const c = clock();
    const m = new Meter({ sink, pricing: PRICING, now: c.now });
    await m.withPurpose("book-check", async () => m.record("getAccountInfo", 2, 2000), "SOL");
    m.record("grpc:transactions", 5, 500, "stream", "BTC");
    m.record("getSlot", 1, 10);
    await m.flush();
    expect(sink.writes).toEqual([]);
    c.advance(60_000);
    await m.flush();
    await m.flush();
    expect(sink.writes).toHaveLength(1);
    const minute = Date.UTC(2026, 10, 28, 12, 0, 0);
    expect(await sink.store.usageSince(0)).toEqual([
      { minute, symbol: "", dimension: "kind", key: "getSlot", calls: 1, bytes: 10, billableCalls: 1 },
      { minute, symbol: "", dimension: "purpose", key: "other", calls: 1, bytes: 10, billableCalls: 1 },
      { minute, symbol: "BTC", dimension: "kind", key: "grpc:transactions", calls: 5, bytes: 500, billableCalls: 0 },
      { minute, symbol: "BTC", dimension: "purpose", key: "stream", calls: 5, bytes: 500, billableCalls: 0 },
      { minute, symbol: "SOL", dimension: "kind", key: "getAccountInfo", calls: 2, bytes: 2000, billableCalls: 2 },
      { minute, symbol: "SOL", dimension: "purpose", key: "book-check", calls: 2, bytes: 2000, billableCalls: 2 },
    ]);
    expect(m.report("1h", "SOL").totals).toMatchObject({ calls: 2, bytes: 2000 });
    expect(m.report("1h").totals).toMatchObject({ calls: 8, bytes: 2510 });
  });

  it("a nested purpose keeps the market of the outer one", async () => {
    const sink = storeSink();
    const m = new Meter({ sink, pricing: PRICING });
    await m.withPurpose("place-order", () => m.withPurpose("confirm", async () => m.record("getSignatureStatuses", 1, 1)), "SOL");
    expect(m.report("1h", "SOL").byPurpose[0]).toMatchObject({ key: "confirm", calls: 1 });
  });

  it("a failed write is retried at the next flush, and calls of a minute loaded at startup are added, not lost", async () => {
    const sink = storeSink();
    const c = clock();
    const m = new Meter({ sink, pricing: PRICING, now: c.now });
    m.record("getSlot", 1, 10);
    c.advance(60_000);
    const add = sink.add;
    sink.add = async () => {
      throw new Error("database down");
    };
    await expect(m.flush()).rejects.toThrow("database down");
    sink.add = add;
    await m.flush();
    // a restart within the same minute: the new process's calls of that minute are written on top
    m.record("getSlot", 1, 10);
    await m.flush(true);
    const again = new Meter({ sink, pricing: PRICING, now: c.now });
    await again.load();
    again.record("getSlot", 1, 10);
    c.advance(60_000);
    await again.flush();
    expect((await sink.store.usageSince(0)).filter((r) => r.dimension === "kind").map((r) => r.calls)).toEqual([1, 2]);
    const third = new Meter({ sink, pricing: PRICING, now: c.now });
    await third.load();
    expect(third.report("1h").totals.calls).toBe(3);
  });

  it("report series buckets by range", () => {
    const c = clock();
    const m = new Meter({ sink: tmpFile(), pricing: PRICING, now: c.now });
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
    const m = new Meter({ sink: tmpFile(), pricing: PRICING, now: c.now });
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
    const m = new Meter({ sink: tmpFile(), pricing: PRICING, fetchImpl: async (_u, init) => ((seen = init?.signal), new Response("{}")) });
    await m.fetch("https://rpc", { method: "POST", body: rpcBody("getSlot") });
    expect(seen).toBeInstanceOf(AbortSignal);
    const mine = new AbortController().signal;
    await m.fetch("https://rpc", { method: "POST", body: rpcBody("getSlot"), signal: mine });
    expect(seen).toBe(mine);
  });
});
