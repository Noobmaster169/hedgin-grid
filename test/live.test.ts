import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveHub } from "../src/live.js";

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
    expect(got).toEqual(['{"n":1}']);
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

  it("LiveHub keeps the newest trades of each market apart, newest first, capped per market", () => {
    const hub = new LiveHub({ snapshot: () => ({}), now: () => 42, keepTrades: 3 });
    expect(hub.live().trades).toEqual({});
    hub.addTrades("SOL", [trade("a"), trade("b")]);
    hub.addTrades("SOL", [trade("c", true), trade("d")]);
    expect(hub.live().trades.SOL!.map((t) => t.signature)).toEqual(["d", "c", "b"]);
    expect(hub.live().trades.SOL![1]).toEqual({ signature: "c", t: 42, blockTime: null, takerSide: "buy", lots: 2, priceTicks: 7000, ours: true });
    hub.addTrades("BTC", [trade("e")]);
    expect(hub.live().trades.BTC!.map((t) => t.signature)).toEqual(["e"]);
    expect(hub.live().trades.SOL!.map((t) => t.signature)).toEqual(["d", "c", "b"]);
    expect(Object.keys(hub.live().trades).sort()).toEqual(["BTC", "SOL"]);
    expect(Object.keys(hub.live()).sort()).toEqual(["rpcProjected30dUsd", "stream", "streamSince", "trades"]);
    // a caller changing its copy changes nothing kept
    hub.live().trades.SOL!.length = 0;
    expect(hub.live().trades.SOL).toHaveLength(3);
  });

  it("LiveHub stamps each trade with its slot's block time, whichever arrives first", () => {
    const hub = new LiveHub({ snapshot: () => ({}), now: () => 42 });
    hub.setBlockTime(7, 1_000);
    hub.addTrades("SOL", [{ ...trade("a"), slot: 7 }, { ...trade("b"), slot: 8 }]);
    hub.addTrades("BTC", [{ ...trade("c"), slot: 8 }]);
    expect(hub.live().trades.SOL!.map((t) => [t.signature, t.blockTime])).toEqual([["b", null], ["a", 1_000]]);
    hub.setBlockTime(8, 2_000);
    expect(hub.live().trades.SOL!.map((t) => [t.signature, t.blockTime])).toEqual([["b", 2_000], ["a", 1_000]]);
    expect(hub.live().trades.BTC!.map((t) => [t.signature, t.blockTime])).toEqual([["c", 2_000]]);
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

  it("LiveHub serialises the state once per change for every subscriber", () => {
    const hub = new LiveHub({ snapshot: () => ({ big: 1n, n: 2 }), now: () => 5 });
    const got: string[] = [];
    hub.subscribe((s) => got.push(s));
    hub.subscribe((s) => got.push(s));
    const stringify = vi.spyOn(JSON, "stringify");
    hub.changed();
    vi.advanceTimersByTime(200);
    expect(stringify).toHaveBeenCalledTimes(1);
    stringify.mockRestore();
    expect(got).toEqual(['{"big":"1","n":2}', '{"big":"1","n":2}']);
  });

  it("LiveHub's push never throws out of its timer: a snapshot or a subscriber that throws is logged", () => {
    const logs: string[] = [];
    let fail = true;
    const hub = new LiveHub({ snapshot: () => {
      if (fail) throw new Error("no state");
      return { ok: true };
    }, now: () => 5, log: (m) => logs.push(m) });
    const got: string[] = [];
    hub.subscribe(() => {
      throw new Error("socket gone");
    });
    hub.subscribe((s) => got.push(s));
    hub.changed();
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
    expect(logs).toEqual(["the state push could not be built: no state"]);
    fail = false;
    hub.changed();
    vi.advanceTimersByTime(200);
    expect(got).toEqual(['{"ok":true}']);
    expect(logs[1]).toBe("a state push failed: socket gone");
  });
});
