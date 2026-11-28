import { describe, expect, it } from "vitest";
import { mergeOlder } from "../../web/src/lib/candles.js";

const bar = (time: number) => ({ time, open: 1, high: 1, low: 1, close: 1 });

describe("loading older candles", () => {
  it("mergeOlder puts an older page in front, ascending, without duplicates", () => {
    expect(mergeOlder([bar(60), bar(120)], [bar(0), bar(60)]).map((b) => b.time)).toEqual([0, 60, 120]);
    expect(mergeOlder([bar(60)], []).map((b) => b.time)).toEqual([60]);
    expect(mergeOlder([], [bar(30), bar(0)]).map((b) => b.time)).toEqual([0, 30]);
  });
});
