import { describe, expect, it } from "vitest";
import { bookView } from "../../web/src/lib/book.js";

const OB = { bids: [[99, 2], [98, 1], [97, 5]] as [number, number][], asks: [[101, 1], [102, 3], [103, 4]] as [number, number][] };

describe("bookView", () => {
  it("bookView shows asks highest first, bids highest first, with running totals from the spread out", () => {
    const v = bookView(OB, 2, [], 1);
    expect(v.asks.map((r) => [r.price, r.size, r.total])).toEqual([[102, 3, 4], [101, 1, 1]]);
    expect(v.bids.map((r) => [r.price, r.size, r.total])).toEqual([[99, 2, 2], [98, 1, 3]]);
  });

  it("bookView scales depth bars to the deepest running total shown", () => {
    const v = bookView(OB, 2, [], 1);
    expect(v.asks[0]!.depth).toBe(1);
    expect(v.bids[1]!.depth).toBe(0.75);
  });

  it("bookView gives the spread and the mid", () => {
    expect(bookView(OB, 3, [], 1)).toMatchObject({ spread: 2, spreadPct: 0.02, mid: 100 });
    expect(bookView({ bids: [], asks: OB.asks }, 3, [], 1)).toMatchObject({ spread: null, mid: null });
  });

  it("bookView marks the levels where our orders rest (within half a tick)", () => {
    const v = bookView(OB, 3, [98.004, 102], 0.01);
    expect(v.bids.map((r) => r.ours)).toEqual([false, true, false]);
    expect(v.asks.map((r) => r.ours)).toEqual([false, true, false]);
  });
});
