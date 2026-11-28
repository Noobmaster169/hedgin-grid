import { describe, expect, it } from "vitest";
import { fillNote } from "../../web/src/lib/fills.js";

const px = (ticks: number) => `$${(ticks / 100).toFixed(2)}`;
const base = { t: 0, side: "buy" as const, priceTicks: 9900, lots: 49 };

describe("fillNote", () => {
  it("fillNote names the counter order a fill placed", () => {
    expect(fillNote({ ...base, counter: { side: "sell", priceTicks: 10000 } }, px)).toBe("sell @ $100.00");
  });

  it("fillNote marks a fill the book check found", () => {
    expect(fillNote({ ...base, counter: { side: "sell", priceTicks: 10000 }, via: "book" }, px)).toBe("sell @ $100.00 · found by book check");
  });

  it("fillNote calls a close a close, not a partial fill", () => {
    expect(fillNote({ ...base, counter: null, via: "close" }, px)).toBe("position close (market)");
    expect(fillNote({ ...base, counter: null }, px)).toBe("partial fill");
  });
});
