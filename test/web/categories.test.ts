import { describe, expect, it } from "vitest";
import { CATEGORIES, categoryOf, inCategory } from "../../web/src/lib/categories.js";

describe("market categories", () => {
  it("follows Phoenix's asset classes, with the unclassified currency pairs as Forex", () => {
    expect(categoryOf({ symbol: "SOL", assetClass: "crypto" })).toBe("crypto");
    expect(categoryOf({ symbol: "NVDA", assetClass: "equities" })).toBe("equities");
    expect(categoryOf({ symbol: "GOLD", assetClass: "commodities" })).toBe("commodities");
    expect(categoryOf({ symbol: "GBPUSD", assetClass: "other" })).toBe("forex");
    expect(categoryOf({ symbol: "EURUSD" })).toBe("forex");
    expect(categoryOf({ symbol: "WEIRD", assetClass: "other" })).toBe("other");
  });

  it("All shows everything; a category shows only its markets", () => {
    expect(inCategory({ symbol: "SOL", assetClass: "crypto" }, "all")).toBe(true);
    expect(inCategory({ symbol: "SOL", assetClass: "crypto" }, "equities")).toBe(false);
    expect(CATEGORIES.map((c) => c.id)).toEqual(["all", "crypto", "equities", "commodities", "forex"]);
  });
});
