import { describe, expect, it } from "vitest";
import { viewForSymbol } from "../../web/src/hooks/traderViewState.js";

describe("trader view per market", () => {
  it("a view loaded for another market is never shown", () => {
    const v = { symbol: "SOL", collateral: 1, equity: 1, position: { size: 2.1, entry: 70, pnl: 0, value: 147, liq: null, funding: 0 }, at: 0 };
    expect(viewForSymbol(v, "ETH")).toBeNull();
    expect(viewForSymbol(v, "SOL")).toBe(v);
    expect(viewForSymbol(null, "SOL")).toBeNull();
  });
});
