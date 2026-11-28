import { describe, expect, it } from "vitest";
import type { GridStateJson } from "../../web/src/lib/api.js";
import { defaultRange, linesForGrid, markersForFills, normalizeRange, previewLines } from "../../web/src/lib/gridLines.js";

// 3 levels at $99/$100/$101 (tick $0.01), empty level 1; one buy fill then one sell fill
const G = {
  config: { symbol: "SOL", lower: 99, upper: 101, levels: 2, usdPerOrder: 10 },
  market: { tickSize: 100, baseLotsDecimals: 2 },
  levelTicks: [9900, 10000, 10100],
  sizeLots: 10,
  e: 1,
  resting: { "0": { side: "buy", priceTicks: 9900, remainingLots: 10, counter: false }, "2": { side: "sell", priceTicks: 10100, remainingLots: 10, counter: false } },
  fills: [
    { t: 2_000_500, side: "sell", priceTicks: 10100, lots: 10, counter: null },
    { t: 1_000_000, side: "buy", priceTicks: 9900, lots: 10, counter: { side: "sell", priceTicks: 10000 } },
  ],
} as unknown as GridStateJson;

describe("grid lines", () => {
  it("linesForGrid colours resting orders and marks the empty level", () => {
    const l = linesForGrid(G);
    expect(l.map((x) => [x.price, x.style])).toEqual([
      [99, "dashed"],
      [100, "dotted"],
      [101, "dashed"],
    ]);
    expect(l[0]!.color).not.toBe(l[2]!.color);
    expect(l[0]!.title).toBe("Lower Price");
    expect(l[2]!.title).toBe("Upper Price");
  });

  it("markersForFills puts buys below and sells above, ascending by time", () => {
    expect(markersForFills(G)).toEqual([
      expect.objectContaining({ time: 1000, position: "belowBar", shape: "arrowUp" }),
      expect.objectContaining({ time: 2000, position: "aboveBar", shape: "arrowDown" }),
    ]);
  });

  it("previewLines spans the range with solid bounds", () => {
    const p = previewLines(98, 102, 4);
    expect(p.map((x) => x.price)).toEqual([98, 99, 100, 101, 102]);
    expect(p[0]!.style).toBe("solid");
    expect(p[2]!.style).toBe("dotted");
  });

  it("previewLines marks sells above the mark, buys below, and leaves the nearest level empty", () => {
    const p = previewLines(98, 102, 4, 100.2);
    expect(p.map((x) => x.title)).toEqual(["Lower Price", "Buy", "", "Sell", "Upper Price"]);
    expect(p[1]!.color).not.toBe(p[3]!.color);
    expect(p[2]!.style).toBe("dotted");
  });

  it("normalizeRange swaps crossed bounds", () => {
    expect(normalizeRange(72, 69)).toEqual({ lower: 69, upper: 72 });
    expect(normalizeRange(69, 72)).toEqual({ lower: 69, upper: 72 });
  });

  it("defaultRange is ±2 % of the mark", () => {
    expect(defaultRange(100)).toEqual({ lower: 98, upper: 102 });
  });
});

describe("dragging a bound", () => {
  it("dragging lower past upper swaps roles and keeps the other bound", async () => {
    const { dragTo } = await import("../../web/src/lib/gridLines.js");
    let s = { lower: 100, upper: 110, dragging: "lower" as "lower" | "upper" };
    s = dragTo(s, 112);
    expect(s).toEqual({ lower: 110, upper: 112, dragging: "upper" });
    s = dragTo(s, 113);
    expect(s).toEqual({ lower: 110, upper: 113, dragging: "upper" });
    s = dragTo(s, 105);
    expect(s).toEqual({ lower: 105, upper: 110, dragging: "lower" });
  });
});

describe("live candle updates", () => {
  it("only a changed or new last bar is an update; anything else replaces the data", async () => {
    const { candleChange } = await import("../../web/src/lib/gridLines.js");
    const bar = (time: number, close = 1) => ({ time, open: 1, high: 1, low: 1, close });
    const prev = [bar(60), bar(120)];
    expect(candleChange(prev, [bar(60), bar(120, 2)])).toBe("update");
    expect(candleChange(prev, [bar(60), bar(120), bar(180)])).toBe("update");
    expect(candleChange(prev, [bar(0), bar(60), bar(120)])).toBe("set");
    expect(candleChange([], [bar(60)])).toBe("set");
    expect(candleChange(prev, [bar(60)])).toBe("set");
    expect(candleChange(prev, prev)).toBe("none");
  });
});
