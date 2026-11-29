import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckScheduler, LiveHub } from "../src/live.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const trade = (signature: string, ours = false) => ({ signature, slot: 1, takerSide: "buy" as const, lots: 2, priceTicks: 7000, ours });

describe("LiveHub", () => {
  it("LiveHub pushes one snapshot for a burst of changes", () => {
    let n = 0;
    const hub = new LiveHub({ snapshot: () => ({ n: ++n }), now: () => 5 });
    const got: unknown[] = [];
    hub.subscribe((s) => got.push(s));
    hub.changed();
    hub.changed();
    hub.changed();
    expect(got).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(got).toEqual([{ n: 1 }]);
  });

  it("LiveHub stops pushing to a subscriber that left", () => {
    const hub = new LiveHub({ snapshot: () => ({}), now: () => 5 });
    const got: unknown[] = [];
    const off = hub.subscribe((s) => got.push(s));
    off();
    hub.changed();
    vi.advanceTimersByTime(200);
    expect(got).toEqual([]);
  });

  it("LiveHub keeps the newest trades of one market, newest first, and starts over on another", () => {
    const hub = new LiveHub({ snapshot: () => ({}), now: () => 42, keepTrades: 3 });
    hub.addTrades("SOL", [trade("a"), trade("b")]);
    hub.addTrades("SOL", [trade("c", true), trade("d")]);
    expect(hub.live().trades.map((t) => t.signature)).toEqual(["d", "c", "b"]);
    expect(hub.live().trades[1]).toEqual({ signature: "c", t: 42, blockTime: null, takerSide: "buy", lots: 2, priceTicks: 7000, ours: true });
    expect(hub.live().tradesSymbol).toBe("SOL");
    hub.addTrades("BTC", [trade("e")]);
    expect(hub.live().trades.map((t) => t.signature)).toEqual(["e"]);
  });

  it("LiveHub stamps each trade with its slot's block time, whichever arrives first", () => {
    const hub = new LiveHub({ snapshot: () => ({}), now: () => 42 });
    hub.setBlockTime(7, 1_000);
    hub.addTrades("SOL", [{ ...trade("a"), slot: 7 }, { ...trade("b"), slot: 8 }]);
    expect(hub.live().trades.map((t) => [t.signature, t.blockTime])).toEqual([["b", null], ["a", 1_000]]);
    hub.setBlockTime(8, 2_000);
    expect(hub.live().trades.map((t) => [t.signature, t.blockTime])).toEqual([["b", 2_000], ["a", 1_000]]);
  });

  it("LiveHub remembers since when the stream has had its status", () => {
    let now = 100;
    const hub = new LiveHub({ snapshot: () => ({}), now: () => now });
    hub.setStream("live");
    now = 500;
    hub.setStream("live"); // the same status again keeps its start
    expect(hub.live().streamSince).toBe(100);
    hub.setStream("offline");
    expect(hub.live().streamSince).toBe(500);
  });

  it("LiveHub reports the stream status and the projected RPC cost", () => {
    const hub = new LiveHub({ snapshot: () => ({}), now: () => 0 });
    expect(hub.live()).toMatchObject({ stream: "off", rpcProjected30dUsd: null });
    hub.setStream("live");
    hub.setRpcProjected(1.25);
    expect(hub.live()).toMatchObject({ stream: "live", rpcProjected30dUsd: 1.25 });
  });
});

describe("CheckScheduler", () => {
  it("CheckScheduler runs one check after the delay however often it is asked", () => {
    let runs = 0;
    const s = new CheckScheduler(2_000, () => void runs++);
    s.request();
    s.request();
    vi.advanceTimersByTime(1_999);
    expect(runs).toBe(0);
    vi.advanceTimersByTime(1);
    expect(runs).toBe(1);
    s.request();
    vi.advanceTimersByTime(2_000);
    expect(runs).toBe(2);
  });
});
