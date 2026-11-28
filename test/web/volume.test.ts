import { describe, expect, it } from "vitest";
import { rollingVolumeUsd } from "../../web/src/lib/volume.js";

const MIN = 60_000;
const now = Date.UTC(2026, 10, 29, 12, 2, 0);
// 5m candles (start times, ms) with their USD volume
const c = (minsAgo: number, usd: number) => ({ time: now - minsAgo * MIN, volumeQuote: usd });

describe("rolling volume", () => {
  it("sums the USD volume of candles that started within the window, the forming one included", () => {
    const candles = [c(242, 999), c(237, 5), c(57, 10), c(52, 20), c(2, 30)];
    expect(rollingVolumeUsd(candles, now, 60 * MIN)).toBe(60);
    expect(rollingVolumeUsd(candles, now, 240 * MIN)).toBe(65);
  });

  it("is null without candles, and ignores missing volumes", () => {
    expect(rollingVolumeUsd([], now, 60 * MIN)).toBeNull();
    expect(rollingVolumeUsd([{ time: now - MIN }, c(2, 7)], now, 60 * MIN)).toBe(7);
  });
});
