import { describe, expect, it } from "vitest";
import { clampPane, fundingCountdown, fundingOver, openInterestUsd } from "../../web/src/lib/perps.js";

describe("perps details", () => {
  it("fundingOver holds the hourly percent flat over the horizon, not compounded", () => {
    expect(fundingOver(0.000594656694481, "1h")).toBe("0.0006%");
    expect(fundingOver(0.000594656694481, "1d")).toBe("0.0143%");
    expect(fundingOver(0.000594656694481, "1y")).toBe("5.21%");
    expect(fundingOver(-0.01, "1h")).toBe("-0.0100%");
  });

  it("fundingCountdown counts down to the next hour", () => {
    expect(fundingCountdown(Date.UTC(2026, 10, 29, 3, 59, 30))).toBe("00:30");
    expect(fundingCountdown(Date.UTC(2026, 10, 29, 3, 0, 0))).toBe("60:00");
  });

  it("openInterestUsd values base-unit open interest at the mark", () => {
    expect(openInterestUsd({ openInterest: 244.439, mark: 358.33 })).toBeCloseTo(87_589.83, 1);
    expect(openInterestUsd(undefined)).toBeNull();
  });
});

describe("pane sizes", () => {
  it("clampPane keeps the bottom panel between 120 px and 70 % of the window", () => {
    expect(clampPane("bottom", 50, 900)).toBe(120);
    expect(clampPane("bottom", 300, 900)).toBe(300);
    expect(clampPane("bottom", 800, 900)).toBe(630);
  });
  it("clampPane keeps the side panel between 300 and 560 px", () => {
    expect(clampPane("side", 200, 1440)).toBe(300);
    expect(clampPane("side", 400, 1440)).toBe(400);
    expect(clampPane("side", 900, 1440)).toBe(560);
  });
});
