import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketFeed } from "../src/feed.js";
import type { MarketTrade, StreamFill } from "../src/stream.js";

function fakeEngine() {
  const e = {
    checks: 0,
    fills: [] as StreamFill[],
    prices: [] as [string, number][],
    check: async () => void e.checks++,
    onFill: async (f: StreamFill) => void e.fills.push(f),
    onPrice: (s: string, p: number) => void e.prices.push([s, p]),
  };
  return e;
}
const trade = (priceTicks: number): MarketTrade => ({ signature: `t${priceTicks}`, slot: 1, takerSide: "buy", lots: 1, priceTicks, ours: false });
const fill: StreamFill = { seq: "s:0", side: "buy", priceTicks: 99, lots: 1, slot: 5, positionAfterLots: 1 };

describe("MarketFeed", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("hands fills to the engine, and every trade's price to the engine and the batch to the hub", () => {
    const e = fakeEngine();
    const hub: MarketTrade[][] = [];
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 60_000, offsetMs: 0, onTrades: (t) => void hub.push(t) });
    f.onFill(fill);
    f.onTrades([trade(10), trade(11)]);
    expect(e.fills).toEqual([fill]);
    expect(e.prices).toEqual([["SOL", 10], ["SOL", 11]]);
    expect(hub).toEqual([[trade(10), trade(11)]]);
    f.close();
  });

  it("checks every checkEveryMs, the first at its offset", () => {
    const e = fakeEngine();
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 60_000, offsetMs: 20_000, onTrades: () => undefined });
    vi.advanceTimersByTime(19_999);
    expect(e.checks).toBe(0);
    vi.advanceTimersByTime(1);
    expect(e.checks).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(e.checks).toBe(2);
    f.close();
  });

  it("with no offset the first periodic check runs at once, then every period", () => {
    const e = fakeEngine();
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 60_000, offsetMs: 0, onTrades: () => undefined });
    vi.advanceTimersByTime(0);
    expect(e.checks).toBe(1);
    vi.advanceTimersByTime(59_999);
    expect(e.checks).toBe(1);
    vi.advanceTimersByTime(1);
    expect(e.checks).toBe(2);
    f.close();
  });

  it("an early check runs once, soonMs after the first of any number of requests", () => {
    const e = fakeEngine();
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 600_000, offsetMs: 300_000, onTrades: () => undefined });
    f.checkSoon();
    f.checkSoon();
    vi.advanceTimersByTime(1_000);
    f.checkSoon();
    vi.advanceTimersByTime(1_000);
    expect(e.checks).toBe(1);
    f.checkSoon();
    vi.advanceTimersByTime(2_000);
    expect(e.checks).toBe(2);
    f.close();
  });

  it("a connect checks at once", () => {
    const e = fakeEngine();
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 600_000, offsetMs: 0, onTrades: () => undefined });
    f.onConnect();
    expect(e.checks).toBe(1);
    f.close();
  });

  it("close clears both timers and drops what arrives after it", () => {
    const e = fakeEngine();
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 60_000, offsetMs: 1_000, onTrades: () => undefined });
    f.checkSoon();
    f.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    f.onFill(fill);
    f.onConnect();
    f.checkSoon();
    expect(e.checks).toBe(0);
    expect(e.fills).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an engine or hub that throws is logged and goes no further", () => {
    const logs: string[] = [];
    const e = fakeEngine();
    e.onFill = () => {
      throw new Error("boom");
    };
    e.onPrice = () => {
      throw new Error("bad price");
    };
    const f = new MarketFeed({ symbol: "SOL", engine: e, checkEveryMs: 60_000, offsetMs: 0, onTrades: () => {
      throw new Error("hub down");
    }, log: (m) => void logs.push(m) });
    expect(() => f.onFill(fill)).not.toThrow();
    expect(() => f.onTrades([trade(1)])).not.toThrow();
    expect(logs).toEqual([expect.stringMatching(/SOL.*boom/), expect.stringMatching(/SOL.*bad price/), expect.stringMatching(/SOL.*hub down/)]);
    f.close();
  });
});
