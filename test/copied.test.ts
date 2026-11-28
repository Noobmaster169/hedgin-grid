import { describe, expect, it } from "vitest";
import { toOrderParams } from "../src/copied/ix/phoenix.js";

describe("copied phoenix order params", () => {
  it("toOrderParams limit orders are post-only with slide", () => {
    const o = toOrderParams({ kind: "limit", side: "long", sizeBase: 1, price: 100, reduceOnly: false }, { tickSize: 1, baseLotsDecimals: 3 }, 0n);
    if (o.kind !== "limit") throw new Error("expected limit");
    expect(o.params.postOnly).toBe(true);
    expect(o.params.slide).toBe(true);
    expect("cancelProvide" in o.params.selfTradeBehavior).toBe(true);
  });
});
