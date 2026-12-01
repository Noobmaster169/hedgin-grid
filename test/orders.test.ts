import { describe, expect, it } from "vitest";
import { openLimitTicks } from "../src/orders.js";

describe("openLimitTicks", () => {
  const top = { bidTicks: 9999, askTicks: 10001 };
  it("a buy may pay the best ask plus maxTicks", () => expect(openLimitTicks("buy", top, 3)).toBe(10004));
  it("a sell may take the best bid less maxTicks", () => expect(openLimitTicks("sell", top, 3)).toBe(9996));
  it("0 ticks is exactly the best price", () => {
    expect(openLimitTicks("buy", top, 0)).toBe(10001);
    expect(openLimitTicks("sell", top, 0)).toBe(9999);
  });
  it("a sell limit below one tick is no limit", () => expect(openLimitTicks("sell", { bidTicks: 2, askTicks: 5 }, 3)).toBeNull());
});
